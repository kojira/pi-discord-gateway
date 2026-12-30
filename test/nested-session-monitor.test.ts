import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NestedSessionTraceMonitor,
  type NestedSessionSource,
} from '../src/session/nested-session-monitor.js';

const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'piscord-nested-session-'));
  roots.push(root);
  return root;
}

function writeJsonl(path: string, records: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function appendRecord(path: string, record: unknown): void {
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

function assistant(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      provider: 'openai-codex',
      model: 'gpt-test',
      ...extra,
    },
  };
}

function harness(root: string): {
  monitor: NestedSessionTraceMonitor;
  lines: string[];
  sources: NestedSessionSource[];
  warn: ReturnType<typeof vi.fn>;
} {
  const lines: string[] = [];
  const sources = [{ jid: 'dc:source', root }];
  const warn = vi.fn();
  const monitor = new NestedSessionTraceMonitor({
    listSources: () => sources,
    emit: (_source, line) => lines.push(line),
    warn,
  });
  return { monitor, lines, sources, warn };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('nested session trace monitoring', () => {
  it('baselines existing child history, ignores top-level JSONL, and forwards only later child turns', () => {
    const root = temporaryRoot();
    const topLevel = join(root, 'parent.jsonl');
    const child = join(root, 'parent', 'run-id', 'run-0', 'session.jsonl');
    writeJsonl(topLevel, [assistant('top-level history')]);
    writeJsonl(child, [
      { type: 'session_info', name: 'subagent-reviewer-run-1' },
      assistant('child history'),
    ]);
    const { monitor, lines } = harness(root);

    monitor.pollOnce();
    expect(lines).toEqual([]);

    appendRecord(topLevel, assistant('top-level live duplicate'));
    appendRecord(child, assistant('child live output'));
    monitor.pollOnce();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('child[subagent-reviewer-run-1]');
    expect(lines[0]).toContain('child live output');
    expect(lines.join('\n')).not.toContain('top-level');
    expect(lines.join('\n')).not.toContain('child history');
  });

  it('captures a child created after monitoring starts even when the channel session root was initially absent', () => {
    const parent = temporaryRoot();
    const root = join(parent, 'not-created-yet');
    const { monitor, lines } = harness(root);
    monitor.pollOnce();

    const child = join(root, 'parent', 'fast-child', 'session.jsonl');
    writeJsonl(child, [
      { type: 'session_info', name: 'fast-child' },
      assistant('created and completed between polls'),
    ]);
    monitor.pollOnce();

    expect(lines).toEqual([
      '🧩 child fast-child started',
      expect.stringContaining('created and completed between polls'),
    ]);
  });

  it.each([
    [5, ['🧩 child fast-child started', expect.stringContaining('live output')]],
    [50, []],
  ])('treats a child born %i ms before activation as new only within a tick', (lag, expected) => {
    const parent = temporaryRoot();
    const root = join(parent, 'not-created-yet');
    const staged = join(parent, 'staged');
    const child = join(staged, 'parent', 'fast-child', 'session.jsonl');
    writeJsonl(child, [{ type: 'session_info', name: 'fast-child' }, assistant('live output')]);
    const activatedAt = statSync(child).birthtimeMs + lag;
    const lines: string[] = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:source', root }],
      emit: (_source, line) => lines.push(line),
      now: () => activatedAt,
    });
    monitor.pollOnce();
    renameSync(staged, root);
    monitor.pollOnce();

    expect(lines).toEqual(expected);
  });

  it('reads a fast-completing child and forwards redacted, bounded tool previews', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();

    const child = join(root, 'parent', 'forks', 'child.jsonl');
    writeJsonl(child, [
      { type: 'session_info', name: 'subagent-worker' },
      { type: 'message', message: { role: 'user', content: 'implement safely' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          provider: 'openai-codex',
          model: 'gpt-test',
          thinkingSignature: `encrypted-signature-secret-${'z'.repeat(300 * 1024)}`,
          content: [
            { type: 'thinking', thinking: 'checking the result' },
            { type: 'text', text: 'completed child output' },
            {
              type: 'toolCall',
              name: 'bash',
              arguments: { authorization: 'Bearer raw-tool-secret', command: 'echo complete' },
            },
          ],
        },
      },
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolName: 'bash',
          content: [{ type: 'text', text: 'API_TOKEN=raw-result-secret completed' }],
          details: { token: 'details-secret' },
          isError: false,
        },
      },
    ]);
    monitor.pollOnce();
    monitor.pollOnce();

    expect(lines).toEqual(
      expect.arrayContaining([
        '🧩 child subagent-worker started',
        expect.stringContaining('👤 child[subagent-worker] user: implement safely'),
        expect.stringContaining('💭 checking the result\ncompleted child output'),
        expect.stringContaining('🛠️ child[subagent-worker] tool bash:'),
        expect.stringContaining('🔧 child[subagent-worker] tool-end bash ok:'),
      ]),
    );
    const output = lines.join('\n');
    expect(output).not.toContain('raw-tool-secret');
    expect(output).not.toContain('raw-result-secret');
    expect(output).toContain('[REDACTED]');
    expect(output).not.toContain('details-secret');
    expect(output).not.toContain('encrypted-signature-secret');
  });

  it('emits ordinary ID-less appends even when timestamps repeat or move backward', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    const sameTimestamp = '2026-01-01T00:00:01.000Z';
    writeJsonl(child, [{ type: 'session_info', name: 'timestamp-child' }]);
    monitor.pollOnce();
    lines.length = 0;

    appendRecord(child, { ...assistant('first same-time output'), timestamp: sameTimestamp });
    appendRecord(child, { ...assistant('second same-time output'), timestamp: sameTimestamp });
    appendRecord(child, {
      ...assistant('out-of-order output'),
      timestamp: '2025-12-31T23:59:59.000Z',
    });
    monitor.pollOnce();

    expect(lines).toEqual([
      expect.stringContaining('first same-time output'),
      expect.stringContaining('second same-time output'),
      expect.stringContaining('out-of-order output'),
    ]);
  });

  it('does not replay historical records copied into a newly discovered fork', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();

    const copiedFork = join(root, 'parent', 'forks', 'copied-history.jsonl');
    writeJsonl(copiedFork, [
      { type: 'session_info', name: 'copied-fork' },
      {
        ...assistant('historical copied child output'),
        timestamp: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);
    monitor.pollOnce();

    expect(lines.join('\n')).not.toContain('historical copied child output');

    appendRecord(copiedFork, {
      ...assistant('live child append'),
      timestamp: new Date(Date.now() + 60_000).toISOString(),
    });
    monitor.pollOnce();

    expect(lines.join('\n')).toContain('live child append');
  });

  it('keeps post-activation records appended before an old file reaches its initial EOF', () => {
    const root = temporaryRoot();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    const cutoff = Date.now() + 10_000;
    writeJsonl(child, [
      { type: 'session_info', name: 'delayed-baseline-child' },
      {
        ...assistant(`historical-${'x'.repeat(600 * 1024)}`),
        timestamp: new Date(cutoff - 1_000).toISOString(),
      },
    ]);
    const lines: string[] = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:source', root }],
      emit: (_source, line) => lines.push(line),
      now: () => cutoff,
    });

    // The first poll consumes only the per-file byte budget, leaving the old
    // file short of EOF while these live records are appended.
    monitor.pollOnce();
    const repeatedTimestamp = new Date(cutoff + 2_000).toISOString();
    appendRecord(child, { ...assistant('first delayed same-time'), timestamp: repeatedTimestamp });
    appendRecord(child, { ...assistant('second delayed same-time'), timestamp: repeatedTimestamp });
    monitor.pollOnce();
    appendRecord(child, {
      ...assistant('delayed older timestamp'),
      timestamp: new Date(cutoff + 1_000).toISOString(),
    });
    monitor.pollOnce();
    monitor.pollOnce();

    const output = lines.join('\n');
    expect(output).not.toContain('historical-');
    for (const expected of [
      'first delayed same-time',
      'second delayed same-time',
      'delayed older timestamp',
    ]) {
      expect(lines.filter((line) => line.includes(expected))).toHaveLength(1);
    }
  });

  it('buffers partial JSON lines and ignores malformed records', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(
      child,
      `${JSON.stringify({ type: 'session_info', name: 'partial-child' })}\nnot-json\n`,
    );
    const record = JSON.stringify(assistant('joined across polls'));
    appendFileSync(child, record.slice(0, 25));

    monitor.pollOnce();
    expect(lines).toEqual(['🧩 child partial-child started']);
    appendFileSync(child, `${record.slice(25)}\n`);
    monitor.pollOnce();

    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('joined across polls');
  });

  it('keeps observing child output after the parent RPC would have settled', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();

    const child = join(root, 'settled-parent', 'async-run', 'run-0', 'session.jsonl');
    writeJsonl(child, [{ type: 'session_info', name: 'async-reviewer' }]);
    monitor.pollOnce();
    lines.length = 0;

    appendRecord(child, assistant('late asynchronous final answer'));
    monitor.pollOnce();
    expect(lines).toEqual([expect.stringContaining('late asynchronous final answer')]);
  });

  it('stops immediately on clear and baselines disabled-period history on re-enable', () => {
    const root = temporaryRoot();
    const { monitor, lines, sources } = harness(root);
    monitor.pollOnce();
    const child = join(root, 'parent', 'forks', 'child.jsonl');
    writeJsonl(child, [{ type: 'session_info', name: 'toggle-child' }, assistant('before clear')]);
    monitor.pollOnce();
    expect(lines.join('\n')).toContain('before clear');

    sources.splice(0);
    monitor.pollOnce();
    appendRecord(child, assistant('while disabled'));
    monitor.pollOnce();

    sources.push({ jid: 'dc:source', root });
    monitor.pollOnce();
    expect(lines.join('\n')).not.toContain('while disabled');
    appendRecord(child, assistant('after re-enable'));
    monitor.pollOnce();
    expect(lines.join('\n')).toContain('after re-enable');
  });

  it('baselines when a webhook is cleared and re-enabled between polling intervals', () => {
    const root = temporaryRoot();
    const { monitor, lines, sources } = harness(root);
    sources[0].epoch = 'webhook-one:token-one';
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    writeJsonl(child, [{ type: 'session_info', name: 'epoch-child' }, assistant('first epoch')]);
    monitor.pollOnce();

    // The monitor cannot observe the transient absent row, so the changed
    // durable webhook route is the re-enable boundary.
    appendRecord(child, assistant('between webhook epochs'));
    sources[0].epoch = 'webhook-two:token-two';
    monitor.pollOnce();
    appendRecord(child, assistant('second epoch'));
    monitor.pollOnce();

    expect(lines.join('\n')).toContain('first epoch');
    expect(lines.join('\n')).not.toContain('between webhook epochs');
    expect(lines.join('\n')).toContain('second epoch');
  });

  it('handles truncation, replacement, and deletion without replaying unrelated files', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    writeJsonl(child, [{ type: 'session_info', name: 'rotating-child' }, assistant('first')]);
    monitor.pollOnce();

    truncateSync(child, 0);
    writeJsonl(child, [
      { type: 'session_info', name: 'truncated-child' },
      assistant('after truncate'),
    ]);
    monitor.pollOnce();
    rmSync(child);
    monitor.pollOnce();
    writeJsonl(child, [
      { type: 'session_info', name: 'replacement-child' },
      assistant('after replace'),
    ]);
    monitor.pollOnce();

    expect(lines.join('\n')).toContain('first');
    expect(lines.join('\n')).toContain('after truncate');
    expect(lines.join('\n')).toContain('after replace');
  });

  it('detects same-inode truncate-and-rewrite with an unchanged prefix and larger final size', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    const header = { type: 'session_info', name: `same-prefix-${'h'.repeat(200)}` };
    writeJsonl(child, [header, assistant('original')]);
    monitor.pollOnce();
    lines.length = 0;

    // Keep the first 128+ bytes identical and rewrite the same inode to a size
    // greater than the previous offset. Prefix-only checks miss this case.
    truncateSync(child, 0);
    writeJsonl(child, [
      header,
      assistant('rewritten-before-old-offset'),
      assistant('x'.repeat(800)),
    ]);
    monitor.pollOnce();

    const output = lines.join('\n');
    expect(output).toContain('rewritten-before-old-offset');
    expect(output).toContain('x'.repeat(100));
    expect(output).not.toContain('original');
  });

  it('does not replay copied fork history after a same-inode header rewrite during the initial scan', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();
    monitor.pollOnce();

    // A fork copies the parent history (old timestamps) into one new file;
    // more records than a single poll reads so the initial scan is partial.
    const fork = join(root, 'parent', 'forks', 'fork.jsonl');
    const historyStartMs = Date.parse('2026-01-01T00:00:00Z');
    const history = Array.from({ length: 1500 }, (_, index) => ({
      ...assistant(`copied-history-${index}`),
      timestamp: new Date(historyStartMs + index * 1000).toISOString(),
    }));
    writeJsonl(fork, [
      { type: 'session', id: 'fork', timestamp: new Date().toISOString(), cwd: '/original' },
      ...history,
    ]);
    const inode = statSync(fork).ino;
    monitor.pollOnce();
    monitor.pollOnce();

    // Rewrite the whole file in place with only the header cwd changed.
    const records = readFileSync(fork, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    records[0] = { ...records[0], cwd: '/aligned' };
    writeFileSync(fork, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    expect(statSync(fork).ino).toBe(inode);

    appendRecord(fork, {
      ...assistant('live-fork-turn'),
      timestamp: new Date(Date.now() + 1000).toISOString(),
    });
    for (let poll = 0; poll < 400; poll += 1) monitor.pollOnce();

    expect(lines.filter((line) => line.includes('copied-history-'))).toEqual([]);
    expect(lines.join('\n')).toContain('live-fork-turn');
  });

  it.runIf(process.platform !== 'win32')(
    'rejects intermediate directory symlinks outside the configured boundary',
    () => {
      const boundary = temporaryRoot();
      const outside = temporaryRoot();
      const outsideChannel = join(outside, 'channel');
      const outsideChild = join(outsideChannel, 'parent', 'child', 'session.jsonl');
      writeJsonl(outsideChild, [assistant('ancestor symlink escape')]);
      symlinkSync(outside, join(boundary, 'alias'));

      const lines: string[] = [];
      const monitor = new NestedSessionTraceMonitor({
        listSources: () => [
          { jid: 'dc:source', root: join(boundary, 'alias', 'channel'), boundary },
        ],
        emit: (_source, line) => lines.push(line),
      });
      monitor.pollOnce();
      monitor.pollOnce();

      expect(lines.join('\n')).not.toContain('ancestor symlink escape');
      expect(monitor.stats().files).toBe(0);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'rejects file and directory swaps between validation and open',
    () => {
      const boundary = temporaryRoot();
      const root = join(boundary, 'channel');
      const outside = temporaryRoot();
      const childDirectory = join(root, 'parent', 'child');
      const child = join(childDirectory, 'session.jsonl');
      const outsideFile = join(outside, 'outside.jsonl');
      writeJsonl(child, [assistant('safe history')]);
      writeJsonl(outsideFile, [assistant('file swap escape')]);

      let swapFile = false;
      let swappedFile = false;
      const lines: string[] = [];
      const monitor = new NestedSessionTraceMonitor({
        listSources: () => [{ jid: 'dc:source', root, boundary }],
        emit: (_source, line) => lines.push(line),
        beforeFileOpen: (path) => {
          if (!swapFile || swappedFile || path !== child) return;
          swappedFile = true;
          rmSync(child);
          symlinkSync(outsideFile, child);
        },
      });
      monitor.pollOnce();
      swapFile = true;
      appendRecord(child, assistant('safe append before swap'));
      monitor.pollOnce();
      expect(lines.join('\n')).not.toContain('file swap escape');

      // Exercise the same validation/open seam for an ancestor directory.
      rmSync(join(root, 'parent'), { recursive: true, force: true });
      writeJsonl(child, [assistant('new safe history')]);
      const outsideDirectory = join(outside, 'external-child');
      writeJsonl(join(outsideDirectory, 'session.jsonl'), [assistant('directory swap escape')]);
      let swappedDirectory = false;
      const directoryMonitor = new NestedSessionTraceMonitor({
        listSources: () => [{ jid: 'dc:directory', root, boundary }],
        emit: (_source, line) => lines.push(line),
        beforeDirectoryOpen: (path) => {
          if (swappedDirectory || path !== childDirectory) return;
          swappedDirectory = true;
          renameSync(childDirectory, `${childDirectory}-old`);
          symlinkSync(outsideDirectory, childDirectory);
        },
      });
      directoryMonitor.pollOnce();
      directoryMonitor.pollOnce();
      expect(lines.join('\n')).not.toContain('directory swap escape');
    },
  );

  it('enforces stable channel and file cursor admission bounds without replay', () => {
    const parent = temporaryRoot();
    const sources = Array.from({ length: 257 }, (_, index) => ({
      jid: `dc:${String(index).padStart(3, '0')}`,
      root: join(parent, `channel-${index}`),
      boundary: parent,
      epoch: `epoch-${index}`,
    }));
    const lines: string[] = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => sources,
      emit: (_source, line) => lines.push(line),
    });
    monitor.pollOnce();
    expect(monitor.stats().channels).toBe(256);

    // Removing one admitted route creates exactly one admission slot.
    sources.shift();
    monitor.pollOnce();
    expect(monitor.stats().channels).toBe(256);
    const newlyAdmittedRoot = sources.at(-1)!.root;
    const child = join(newlyAdmittedRoot, 'parent', 'child', 'session.jsonl');
    writeJsonl(child, [assistant('newly admitted live output')]);
    for (let index = 0; index < 20; index += 1) monitor.pollOnce();
    expect(lines.join('\n')).toContain('newly admitted live output');

    monitor.stop();
    const boundedRoot = sources[0].root;
    for (let index = 0; index < 513; index += 1) {
      writeJsonl(join(boundedRoot, 'parent', String(index), 'session.jsonl'), [
        assistant('history'),
      ]);
    }
    const fileMonitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:files', root: boundedRoot, boundary: parent }],
      emit: (_source, line) => lines.push(line),
    });
    for (let index = 0; index < 12; index += 1) fileMonitor.pollOnce();
    expect(fileMonitor.stats().files).toBeLessThanOrEqual(512);
    expect(fileMonitor.stats().files + fileMonitor.stats().dormantFiles).toBe(513);
    fileMonitor.stop();
  });

  it('keeps forwarding new and resumed child transcripts after a channel exceeds active cursor capacity', () => {
    const root = temporaryRoot();
    for (let index = 0; index < 700; index += 1) {
      writeJsonl(join(root, 'parent', `old-${String(index).padStart(4, '0')}`, 'session.jsonl'), [
        assistant(`finished history ${index}`),
      ]);
    }
    const { monitor, lines, warn } = harness(root);
    for (let index = 0; index < 20; index += 1) monitor.pollOnce();
    expect(monitor.stats().files).toBeLessThanOrEqual(512);
    expect(monitor.stats().files + monitor.stats().dormantFiles).toBe(700);
    expect(lines.join('\n')).not.toContain('finished history');

    const fresh = join(root, 'parent', 'zz-new-child', 'session.jsonl');
    writeJsonl(fresh, [assistant('new child after capacity')]);
    for (let index = 0; index < 20; index += 1) monitor.pollOnce();
    expect(lines.join('\n')).toContain('new child after capacity');

    // Every historical transcript is now either active or dormant; appending to
    // any of them is still forwarded exactly once without replaying history.
    for (const index of [0, 350, 699]) {
      appendRecord(
        join(root, 'parent', `old-${String(index).padStart(4, '0')}`, 'session.jsonl'),
        assistant(`resumed child ${index}`),
      );
    }
    for (let index = 0; index < 20; index += 1) monitor.pollOnce();
    const output = lines.join('\n');
    for (const index of [0, 350, 699]) {
      expect(output.split(`resumed child ${index}`).length - 1).toBe(1);
    }
    expect(output).not.toContain('finished history');
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'Nested session transcript cursor admission limit reached',
    );
    monitor.stop();
  });

  it('does not replay long historical transcripts skipped while active capacity was saturated', () => {
    const root = temporaryRoot();
    for (let index = 0; index < 700; index += 1) {
      writeJsonl(
        join(root, 'parent', `old-${String(index).padStart(4, '0')}`, 'session.jsonl'),
        Array.from({ length: 60 }, (_, line) =>
          line % 2 === 0
            ? assistant(`finished history ${index}`)
            : { ...assistant(`finished history ${index}`), timestamp: '2020-01-01T00:00:00.000Z' },
        ),
      );
    }
    const { monitor, lines } = harness(root);
    for (let index = 0; index < 400; index += 1) monitor.pollOnce();
    expect(monitor.stats().files + monitor.stats().dormantFiles).toBe(700);
    expect(lines.join('\n')).not.toContain('finished history');

    writeJsonl(join(root, 'parent', 'zz-new-child', 'session.jsonl'), [assistant('fresh child')]);
    for (let index = 0; index < 40; index += 1) monitor.pollOnce();
    expect(lines.join('\n')).toContain('fresh child');
    expect(lines.join('\n')).not.toContain('finished history');
    monitor.stop();
  }, 30_000);

  it('sweeps dormant cursors for deleted transcripts and handles dormant truncation', () => {
    const root = temporaryRoot();
    let now = 1_000_000;
    const lines: string[] = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:sweep', root }],
      emit: (_source, line) => lines.push(line),
      now: () => now,
    });
    monitor.pollOnce();
    const deleted = join(root, 'parent', 'deleted', 'session.jsonl');
    const truncated = join(root, 'parent', 'truncated', 'session.jsonl');
    writeJsonl(deleted, [assistant('deleted live')]);
    writeJsonl(truncated, [assistant('truncated live'), assistant('more padding output')]);
    for (let index = 0; index < 3; index += 1) monitor.pollOnce();
    now += 6 * 60_000;
    monitor.pollOnce();
    expect(monitor.stats()).toMatchObject({ files: 0, dormantFiles: 2 });

    rmSync(dirname(deleted), { recursive: true, force: true });
    writeFileSync(truncated, `${JSON.stringify(assistant('rewritten'))}\n`);
    for (let index = 0; index < 6; index += 1) monitor.pollOnce();
    expect(monitor.stats().dormantFiles).toBe(0);
    expect(monitor.stats().files).toBe(1);
    expect(lines.join('\n').split('rewritten').length - 1).toBe(1);
    monitor.stop();
  });

  it('stops admitting at the dormant cap without evicting or replaying', async () => {
    const root = temporaryRoot();
    const lines: string[] = [];
    const warn = vi.fn();
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:cap', root }],
      emit: (_source, line) => lines.push(line),
      warn,
      limits: {
        activeFilesPerChannel: 4,
        dormantFilesPerChannel: 3,
        dormantFilesGlobal: 100,
        dormantAfterIdleMs: 0,
      },
    });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    monitor.pollOnce();
    const children = Array.from({ length: 12 }, (_, index) =>
      join(root, 'parent', `child-${String(index).padStart(2, '0')}`, 'session.jsonl'),
    );
    for (const [index, child] of children.entries()) {
      await tick();
      writeJsonl(child, [assistant(`child output ${index}`)]);
      await tick();
      appendRecord(child, {
        ...assistant(`child output ${index} timed`),
        timestamp: new Date().toISOString(),
      });
      for (let poll = 0; poll < 3; poll += 1) monitor.pollOnce();
    }
    for (let poll = 0; poll < 60; poll += 1) {
      await tick();
      monitor.pollOnce();
    }
    const counts = () =>
      children.map((_, index) => lines.join('\n').split(`child output ${index} timed`).length - 1);
    // 4 active + 3 dormant cursors fit; later children are not admitted, and
    // nothing already delivered is ever repeated.
    expect(monitor.stats().files + monitor.stats().dormantFiles).toBe(7);
    expect(counts().every((count) => count <= 1)).toBe(true);
    expect(counts().slice(0, 7)).toEqual(Array(7).fill(1));
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      'Nested session transcript cursor admission limit reached',
    );

    // Dormant cursors remain revivable at the cap.
    appendRecord(children[0], assistant('dormant append at cap'));
    for (let poll = 0; poll < 20; poll += 1) {
      await tick();
      monitor.pollOnce();
    }
    expect(lines.join('\n').split('dormant append at cap').length - 1).toBe(1);
    expect(counts().every((count) => count <= 1)).toBe(true);
    monitor.stop();
  });

  it('demotes idle child transcripts and revives them on append', () => {
    const root = temporaryRoot();
    let now = 1_000_000;
    const lines: string[] = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:idle', root }],
      emit: (_source, line) => lines.push(line),
      now: () => now,
    });
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    writeJsonl(child, [assistant('first live output')]);
    monitor.pollOnce();
    monitor.pollOnce();
    expect(lines.join('\n')).toContain('first live output');
    now += 6 * 60_000;
    monitor.pollOnce();
    expect(monitor.stats()).toMatchObject({ files: 0, dormantFiles: 1 });

    appendRecord(child, assistant('after dormant append'));
    for (let index = 0; index < 4; index += 1) monitor.pollOnce();
    const output = lines.join('\n');
    expect(output.split('first live output').length - 1).toBe(1);
    expect(output.split('after dormant append').length - 1).toBe(1);
    expect(monitor.stats().files).toBe(1);
    monitor.stop();
  });

  it('continues incremental directory discovery beyond one bounded poll', () => {
    const root = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.pollOnce();
    const directory = join(root, 'parent');
    mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 4200; index += 1) {
      writeFileSync(join(directory, `junk-${String(index).padStart(5, '0')}`), 'x');
    }
    const child = join(directory, 'zzzz-child.jsonl');
    writeJsonl(child, [assistant('found after bounded discovery continuation')]);

    for (let index = 0; index < 12; index += 1) monitor.pollOnce();
    expect(lines.join('\n')).toContain('found after bounded discovery continuation');
    monitor.stop();
  });

  it('carries the snapshotted webhook epoch with every emitted record', () => {
    const root = temporaryRoot();
    const sources: NestedSessionSource[] = [{ jid: 'dc:source', root, epoch: 'old-epoch' }];
    const emitted: Array<{ epoch: string | undefined; line: string }> = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => sources,
      emit: (source, line) => {
        emitted.push({ epoch: source.epoch, line });
        sources[0] = { ...sources[0], epoch: 'new-epoch' };
      },
    });
    monitor.pollOnce();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    writeJsonl(child, [assistant('old epoch output')]);
    monitor.pollOnce();

    expect(emitted).toEqual([
      { epoch: 'old-epoch', line: expect.stringContaining('old epoch output') },
    ]);
  });

  it('does not replay history after transient root, directory, and file-open failures', () => {
    for (const failure of ['root', 'directory', 'file'] as const) {
      const root = temporaryRoot();
      const child = join(root, 'parent', 'child', 'session.jsonl');
      writeJsonl(child, [
        { type: 'session_info', name: `${failure}-child`, timestamp: 1_000 },
        assistant('historical', { timestamp: 1_000 }),
      ]);
      let now = 2_000;
      let failed = false;
      const lines: string[] = [];
      const failOnce = () => {
        if (failed) return;
        failed = true;
        throw new Error(`transient ${failure} failure`);
      };
      const monitor = new NestedSessionTraceMonitor({
        listSources: () => [{ jid: `dc:${failure}`, root }],
        emit: (_source, line) => lines.push(line),
        now: () => now,
        ...(failure === 'root' ? { beforeRootOpen: failOnce } : {}),
        ...(failure === 'directory'
          ? {
              beforeDirectoryOpen: (path) => {
                if (path.endsWith(join('parent', 'child'))) failOnce();
              },
            }
          : {}),
        ...(failure === 'file' ? { beforeFileOpen: failOnce } : {}),
      });

      monitor.pollOnce();
      now = 3_000;
      appendRecord(child, assistant('before admission after recovery', { timestamp: 3_000 }));
      for (let index = 0; index < 4; index += 1) monitor.pollOnce();
      now = 4_000;
      appendRecord(child, assistant('live after admission', { timestamp: 4_000 }));
      monitor.pollOnce();

      const output = lines.join('\n');
      expect(output).toContain('live after admission');
      expect(output).not.toContain('before admission after recovery');
      expect(output).not.toContain('historical');
      expect(output).not.toContain(`${failure}-child started`);
    }
  });

  it('does not backfill an old file discovered after a long initial scan', () => {
    const root = temporaryRoot();
    const directory = join(root, 'parent');
    mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 700; index += 1) {
      writeFileSync(join(directory, `junk-${String(index).padStart(5, '0')}`), 'x');
    }
    const child = join(directory, 'zzzz-child.jsonl');
    writeJsonl(child, [
      { type: 'session_info', name: 'late-discovery', timestamp: 1_000 },
      assistant('pre-activation history', { timestamp: 1_000 }),
    ]);
    let now = 2_000;
    let allowAdmission = false;
    const lines: string[] = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => [{ jid: 'dc:source', root }],
      emit: (_source, line) => lines.push(line),
      now: () => now,
      // readdir order is filesystem-dependent; do not assume zzzz sorts last.
      beforeFileOpen: (path) => {
        if (path === child && !allowAdmission) throw new Error('admission deferred');
      },
    });

    monitor.pollOnce();
    now = 3_000;
    appendRecord(child, assistant('before admission append', { timestamp: 3_000 }));
    now = 3_500;
    allowAdmission = true;
    for (let index = 0; index < 5; index += 1) monitor.pollOnce();
    now = 4_000;
    appendRecord(child, assistant('after admission append', { timestamp: 4_000 }));
    monitor.pollOnce();

    const output = lines.join('\n');
    expect(output).toContain('after admission append');
    expect(output).not.toContain('before admission append');
    expect(output).not.toContain('pre-activation history');
  });

  it('applies global per-poll budgets and round-robin progress under tiny-line floods', () => {
    const parent = temporaryRoot();
    const sources = ['a', 'b'].map((name) => ({
      jid: `dc:${name}`,
      root: join(parent, name),
      boundary: parent,
    }));
    const lines: Array<{ jid: string; line: string }> = [];
    const monitor = new NestedSessionTraceMonitor({
      listSources: () => sources,
      emit: (source, line) => lines.push({ jid: source.jid, line }),
    });
    monitor.pollOnce();

    for (const source of sources) {
      const child = join(source.root, 'parent', 'child', 'session.jsonl');
      writeJsonl(
        child,
        Array.from({ length: 1_000 }, (_, index) => assistant(`${source.jid}-${index}`)),
      );
    }
    monitor.pollOnce();

    expect(lines.some((entry) => entry.jid === 'dc:a')).toBe(true);
    expect(lines.some((entry) => entry.jid === 'dc:b')).toBe(true);
    const usage = monitor.lastPollUsage();
    expect(usage).toMatchObject({
      channels: 2,
      discoveryEntries: expect.any(Number),
      directoryOpens: expect.any(Number),
      fileOpens: expect.any(Number),
      bytes: expect.any(Number),
      lines: expect.any(Number),
      emittedLines: expect.any(Number),
    });
    expect(usage.channels).toBeLessThanOrEqual(16);
    expect(usage.discoveryEntries).toBeLessThanOrEqual(4096);
    expect(usage.directoryOpens).toBeLessThanOrEqual(512);
    expect(usage.fileOpens).toBeLessThanOrEqual(1024);
    expect(usage.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(usage.lines).toBeLessThanOrEqual(2048);
    expect(usage.emittedLines).toBeLessThanOrEqual(512);

    // Each file retained its unread continuation; a later tick progresses
    // instead of replaying the first bounded batch.
    const firstCount = lines.length;
    monitor.pollOnce();
    expect(lines.length).toBeGreaterThan(firstCount);
  });

  it('bounds oversized lines, ignores symlinks, and releases cursor memory on shutdown', () => {
    const root = temporaryRoot();
    const outside = temporaryRoot();
    const { monitor, lines } = harness(root);
    monitor.start();
    const child = join(root, 'parent', 'child', 'session.jsonl');
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(
      child,
      `${'x'.repeat(2 * 1024 * 1024 + 1)}\n${JSON.stringify(assistant('after oversized'))}\n`,
    );
    const outsideFile = join(outside, 'secret.jsonl');
    writeJsonl(outsideFile, [assistant('symlink escape')]);
    if (process.platform !== 'win32')
      symlinkSync(outsideFile, join(dirname(child), 'escape.jsonl'));

    for (let index = 0; index < 10; index += 1) monitor.pollOnce();
    expect(lines.filter((line) => line.includes('oversized'))).toHaveLength(2);
    expect(lines.join('\n')).toContain('after oversized');
    expect(lines.join('\n')).not.toContain('symlink escape');
    expect(monitor.stats().pendingBytes).toBeLessThanOrEqual(4 * 1024 * 1024);

    monitor.stop();
    appendRecord(child, assistant('after shutdown'));
    monitor.pollOnce();
    expect(lines.join('\n')).not.toContain('after shutdown');
    expect(monitor.stats()).toEqual({ channels: 0, files: 0, dormantFiles: 0, pendingBytes: 0 });
  });
});
