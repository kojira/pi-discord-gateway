/**
 * Live background subagent runs of one resident Pi, read from the status files
 * pi-subagents keeps under the PI_SUBAGENTS_TEMP_ROOT the Gateway gave that Pi.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** pi-subagents AsyncStatus states without a running owner; `queued` and `running` are live. */
const ENDED_STATES = ['complete', 'failed', 'partial', 'paused', 'stopped', 'rejected'];
/** pi-subagents gives up on an owner it cannot verify after the same silence. */
const SILENT_RUN_MS = 24 * 60 * 60_000;
/** A run directory is created shortly before its first status. */
const LAUNCH_GRACE_MS = 60_000;
/** A just-ended run still has to notify its parent Pi. */
const NOTICE_GRACE_MS = 5_000;
/** Undelivered results normally clear at once; one Pi never collects must not block. */
const RESULT_GRACE_MS = 2 * 60_000;

export function hasLiveSubagentRuns(tempRoot: string, now = Date.now()): boolean {
  if (!tempRoot) return false;
  const nested = join(tempRoot, 'nested-subagent-runs');
  const results = join(tempRoot, 'async-subagent-results');
  try {
    const runDirs = [...list(join(tempRoot, 'async-subagent-runs')), ...list(nested).flatMap(list)];
    if (runDirs.some((dir) => isRunLive(dir, now))) return true;
    return [...list(results), ...list(join(results, 'result-pending')).flatMap(list)].some(
      (file) => file.endsWith('.json') && ageMs(file, now) < RESULT_GRACE_MS,
    );
  } catch {
    // An unreadable run store cannot prove that nothing is running.
    return true;
  }
}

function isRunLive(dir: string, now: number): boolean {
  const statusFile = join(dir, 'status.json');
  const statusAge = ageMs(statusFile, now);
  if (statusAge === Infinity) return ageMs(dir, now) < LAUNCH_GRACE_MS;
  if (statusAge < NOTICE_GRACE_MS) return true;
  let status: { state?: unknown; pid?: unknown; displayDismissedAt?: unknown } | null = null;
  try {
    status = JSON.parse(readFileSync(statusFile, 'utf8'));
  } catch {
    // Unreadable: live until it has been silent for too long.
  }
  if (ENDED_STATES.includes(status?.state as string)) return false;
  // The user dismissed a workflow whose controller is gone.
  if (status?.displayDismissedAt !== undefined) return false;
  if (typeof status?.pid === 'number' && !isProcessAlive(status.pid)) return false;
  return statusAge < SILENT_RUN_MS;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Entries of a directory, without pi-subagents' dot-named indexes; missing means none. */
function list(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => join(dir, name));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

/** Infinity when the file does not exist. */
function ageMs(path: string, now: number): number {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? now - stat.mtimeMs : Infinity;
}
