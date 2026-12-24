import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasLiveSubagentRuns } from '../src/agent/subagent-runs.js';

const MINUTE = 60_000;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'piscord-runs-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeAged(path: string, content: string, ageMs: number): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  const time = new Date(Date.now() - ageMs);
  utimesSync(file, time, time);
}

const RUN_STATUS = 'async-subagent-runs/run-1/status.json';
const writeRun = (status: object, ageMs = 10 * MINUTE, path = RUN_STATUS) =>
  writeAged(path, JSON.stringify(status), ageMs);

describe('hasLiveSubagentRuns', () => {
  it('finds nothing in a missing or empty run store', () => {
    expect(hasLiveSubagentRuns(join(root, 'missing'))).toBe(false);
    mkdirSync(join(root, 'async-subagent-runs', '.active-runs'), { recursive: true });
    expect(hasLiveSubagentRuns(root)).toBe(false);
  });

  it.each(['queued', 'running', 'some-future-state'])('treats %s as live', (state) => {
    writeRun({ state, pid: process.pid });
    expect(hasLiveSubagentRuns(root)).toBe(true);
  });

  it.each(['complete', 'failed', 'partial', 'paused', 'stopped', 'rejected'])(
    'treats %s as ended, after a moment to notify the parent',
    (state) => {
      writeRun({ state, pid: process.pid }, 0);
      expect(hasLiveSubagentRuns(root)).toBe(true);
      writeRun({ state, pid: process.pid });
      expect(hasLiveSubagentRuns(root)).toBe(false);
    },
  );

  it('does not wait for a dead owner or a dismissed workflow', () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeRun({ state: 'running', pid: dead });
    expect(hasLiveSubagentRuns(root)).toBe(false);
    writeRun({ state: 'running', pid: process.pid, displayDismissedAt: 1 });
    expect(hasLiveSubagentRuns(root)).toBe(false);
  });

  it('treats an unreadable status or unknown owner as live until it is silent for a day', () => {
    writeAged(RUN_STATUS, '{', 60 * MINUTE);
    expect(hasLiveSubagentRuns(root)).toBe(true);
    writeRun({ state: 'running' }, 60 * MINUTE);
    expect(hasLiveSubagentRuns(root)).toBe(true);
    writeRun({ state: 'running' }, 25 * 60 * MINUTE);
    expect(hasLiveSubagentRuns(root)).toBe(false);
  });

  it('covers a run being launched, nested runs and undelivered results', () => {
    const launching = join(root, 'async-subagent-runs', 'run-1');
    mkdirSync(launching, { recursive: true });
    expect(hasLiveSubagentRuns(root)).toBe(true);
    expect(hasLiveSubagentRuns(root, Date.now() + 2 * MINUTE)).toBe(false);
    rmSync(launching, { recursive: true });

    const nested = 'nested-subagent-runs/run-1/run-2/status.json';
    writeRun({ state: 'running', pid: process.pid }, 10 * MINUTE, nested);
    expect(hasLiveSubagentRuns(root)).toBe(true);
    writeRun({ state: 'complete' }, 10 * MINUTE, nested);
    expect(hasLiveSubagentRuns(root)).toBe(false);

    writeAged('async-subagent-results/run-1.json', '{}', MINUTE);
    expect(hasLiveSubagentRuns(root)).toBe(true);
    writeAged('async-subagent-results/run-1.json', '{}', 10 * MINUTE);
    expect(hasLiveSubagentRuns(root)).toBe(false);
    writeAged('async-subagent-results/result-pending/session/run-1.json', '{}', MINUTE);
    expect(hasLiveSubagentRuns(root)).toBe(true);
  });
});
