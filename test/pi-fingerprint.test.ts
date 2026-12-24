import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const previousEnv = { ...process.env };
let root: string;
let fingerprint: (maxAgeMs?: number) => string | undefined;

function write(path: string, content: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
const settings = (value: object) => write('agent/settings.json', JSON.stringify(value));

/** Run a change and report whether it changed the fingerprint. */
function changes(change: () => void): boolean {
  const before = fingerprint();
  expect(before).toMatch(/^[0-9a-f]{64}$/);
  change();
  const after = fingerprint();
  expect(after).toMatch(/^[0-9a-f]{64}$/);
  return before !== after;
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'piscord-fingerprint-')));
  process.env.PIDG_CONFIG = join(root, 'missing.env');
  process.env.PI_BIN = write('bin/pi', '#!/usr/bin/env node\n');
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  vi.resetModules();
  ({ currentPiFingerprint: fingerprint } = await import('../src/agent/pi-fingerprint.js'));
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  rmSync(root, { recursive: true, force: true });
});

describe('currentPiFingerprint', () => {
  it('is stable, and ignores credentials and unrelated settings', () => {
    write('ext/index.ts', 'export default 1;');
    settings({ extensions: ['../ext/index.ts'], defaultModel: 'a' });
    expect(changes(() => {})).toBe(false);
    expect(changes(() => settings({ extensions: ['../ext/index.ts'], defaultModel: 'b' }))).toBe(
      false,
    );
    expect(changes(() => write('agent/auth.json', '{"key":"x"}'))).toBe(false);
    // Rewriting identical content is not a new version.
    expect(changes(() => write('ext/index.ts', 'export default 1;'))).toBe(false);
  });

  it('follows an extension and its local modules, not its neighbours', () => {
    write('ext/index.ts', "import { a } from './failover.ts';\nimport b from './lib/b.js';\n");
    write('ext/failover.ts', "export * from '../shared';\n");
    write('ext/lib/b.ts', 'export default 1;');
    write('shared/index.ts', 'export const a = 1;');
    settings({ extensions: [join(root, 'ext/index.ts')] });
    for (const file of ['ext/index.ts', 'ext/failover.ts', 'ext/lib/b.ts', 'shared/index.ts']) {
      const content = readFileSync(join(root, file), 'utf8');
      expect(
        changes(() => write(file, `${content}// changed`)),
        file,
      ).toBe(true);
    }
    for (const file of ['ext/index.ts.bak-1', 'ext/backups/index.ts', 'ext/node_modules/x/a.js'])
      expect(
        changes(() => write(file, 'x')),
        file,
      ).toBe(false);
  });

  it('covers the auto-discovered extensions directory', () => {
    expect(changes(() => write('agent/extensions/one.ts', '1'))).toBe(true);
    expect(changes(() => write('agent/extensions/two/index.ts', '1'))).toBe(true);
    expect(changes(() => write('agent/extensions/two/index.ts', '2'))).toBe(true);
    expect(changes(() => write('agent/extensions/notes.md', '1'))).toBe(false);
    write('agent/extensions/three/package.json', '{"pi":{"extensions":["./main.ts"]}}');
    write('agent/extensions/three/main.ts', '1');
    expect(changes(() => write('agent/extensions/three/main.ts', '2'))).toBe(true);
  });

  it('identifies packages by resolved path and package.json', () => {
    const release = (name: string, version: string) =>
      dirname(write(`${name}/package.json`, JSON.stringify({ version })));
    release('v1', '1');
    release('v2', '1');
    symlinkSync(join(root, 'v1'), join(root, 'current'));
    settings({ packages: ['../current'] });
    expect(changes(() => release('v1', '2'))).toBe(true);
    expect(changes(() => write('v1/data.json', '1'))).toBe(false);
    expect(
      changes(() => {
        rmSync(join(root, 'current'));
        symlinkSync(join(root, 'v2'), join(root, 'current'));
      }),
    ).toBe(true);

    settings({ packages: ['npm:@scope/pkg@^1', { source: 'git:github.com/user/repo@main' }] });
    expect(changes(() => release('agent/npm/node_modules/@scope/pkg', '1'))).toBe(true);
    expect(changes(() => release('agent/git/github.com/user/repo', '1'))).toBe(true);
  });

  it('follows PI_BIN, its symlink target and the package it belongs to', () => {
    write('pi-1/package.json', '{"version":"1"}');
    write('pi-1/dist/cli.js', 'cli');
    rmSync(join(root, 'bin/pi'));
    symlinkSync(join(root, 'pi-1/dist/cli.js'), join(root, 'bin/pi'));
    expect(changes(() => write('pi-1/package.json', '{"version":"2"}'))).toBe(true);
    expect(changes(() => (process.env.PI_BIN = write('bin/other', 'other')))).toBe(true);
    chmodSync(process.env.PI_BIN!, 0o755);
    process.env.PATH = join(root, 'bin');
    process.env.PI_BIN = 'other';
    expect(changes(() => write('bin/other', 'changed'))).toBe(true);
  });

  it('reads a shell wrapper: its agent directory and the Pi it runs', () => {
    delete process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = root;
    write('pi/package.json', '{"version":"1"}');
    write('pi/dist/cli.js', 'cli');
    const wrapper = (assignment: string) =>
      write('bin/pi', `#!/bin/sh\n${assignment}\nexec node '${root}/pi/dist/cli.js' "$@"\n`);
    wrapper('export PI_CODING_AGENT_DIR="$HOME/custom"');
    expect(changes(() => write('custom/extensions/a.ts', '1'))).toBe(true);
    expect(changes(() => write('.pi/agent/extensions/a.ts', '1'))).toBe(false);
    expect(changes(() => write('pi/package.json', '{"version":"2"}'))).toBe(true);
    wrapper('PI_CODING_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/fallback}"');
    expect(changes(() => write('fallback/extensions/a.ts', '1'))).toBe(true);
    wrapper('# no agent directory');
    expect(changes(() => write('.pi/agent/extensions/a.ts', '2'))).toBe(true);
    wrapper('PI_CODING_AGENT_DIR="$(pick-dir)"');
    expect(fingerprint()).toBeUndefined();
  });

  it('is undefined while anything it needs cannot be read', () => {
    settings({ extensions: ['../ext/missing.ts'] });
    expect(fingerprint()).toBeUndefined();
    write('agent/settings.json', '{ half');
    expect(fingerprint()).toBeUndefined();
    settings({});
    expect(fingerprint()).toBeDefined();
    process.env.PI_BIN = join(root, 'missing-pi');
    expect(fingerprint()).toBeUndefined();
  });

  it('reuses a recent result for polling', () => {
    const first = fingerprint();
    write('agent/extensions/one.ts', '1');
    expect(fingerprint(60_000)).toBe(first);
    expect(fingerprint()).not.toBe(first);
  });
});
