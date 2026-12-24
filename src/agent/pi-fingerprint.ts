/**
 * Version fingerprint of the code a Pi start would load: the configured PI_BIN plus
 * the extensions and packages in Pi's agent directory (docs/design/resident-pi.md).
 *
 * Only code identity is read. Credentials and other settings never enter the hash.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentPiBin } from '../config.js';
import { logger } from '../logger.js';

const CODE_EXTENSIONS = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.tsx', '.jsx'];
/** Larger files (compiled Pi binaries) are identified by size and mtime. */
const MAX_HASHED_BYTES = 2 * 1024 * 1024;
const RELATIVE_LITERAL = /['"`](\.{1,2}\/[^'"`\n]+)['"`]/gu;

interface SourceFile {
  stamp: string;
  digest: string;
  /** Text of files up to MAX_HASHED_BYTES; launcher scripts and modules are parsed. */
  text: string;
}

const sourceFiles = new Map<string, SourceFile>();
let latest: { at: number; value: string | undefined } | undefined;
let reportedError = '';

/**
 * Fingerprint of what a Pi started now would load, or undefined when it cannot be
 * read. A result up to `maxAgeMs` old is reused; unchanged files are only stat'ed.
 */
export function currentPiFingerprint(maxAgeMs = 0): string | undefined {
  if (latest && Date.now() - latest.at < maxAgeMs) return latest.value;
  let value: string | undefined;
  try {
    value = computeFingerprint(currentPiBin());
    reportedError = '';
  } catch (error: any) {
    if (error.message !== reportedError) {
      reportedError = error.message;
      logger.warn({ err: error.message }, 'Cannot read the Pi version; automatic reload is off');
    }
  }
  latest = { at: Date.now(), value };
  return value;
}

function computeFingerprint(piBin: string): string {
  const parts = new Set<string>();
  const agentDir = addLauncher(parts, piBin);
  const settings = readAgentSettings(join(agentDir, 'settings.json'));

  for (const entry of settings.extensions) {
    parts.add(`extension ${entry}`);
    // Patterns only filter discovered files; Pi applies them.
    if (/^[!+-]|[*?]/u.test(entry)) continue;
    addExtension(parts, resolveFrom(agentDir, entry));
  }
  const discovered = join(agentDir, 'extensions');
  if (existsSync(discovered)) addExtension(parts, discovered);
  for (const entry of settings.packages) addPackage(parts, agentDir, entry);

  return createHash('sha256')
    .update([...parts].sort().join('\n'))
    .digest('hex');
}

/** Hash the launcher and return the agent directory the started Pi will use. */
function addLauncher(parts: Set<string>, piBin: string): string {
  const bin = realpathSync(findExecutable(piBin));
  const launcher = addFile(parts, bin);
  addOwningPackage(parts, bin);
  let agentDir = process.env.PI_CODING_AGENT_DIR;
  if (/^#!.*sh\b/u.test(launcher.text)) {
    // A shell wrapper can set the agent directory and exec Pi through a stable path.
    const assigned = launcher.text.match(
      /^[^#\n]*\bPI_CODING_AGENT_DIR=("[^"\n]*"|'[^'\n]*'|[^\s;]+)/mu,
    )?.[1];
    if (assigned) agentDir = expandShellValue(assigned);
    const script = launcher.text.replace(/\$\{HOME\}|\$HOME\b/gu, homedir());
    for (const [path] of script.matchAll(/\/[^\s"'`:;=$]+/gu)) {
      if (!CODE_EXTENSIONS.includes(extname(path)) || !isFile(path)) continue;
      const target = realpathSync(path);
      addFile(parts, target);
      addOwningPackage(parts, target);
    }
  }
  return agentDir ? resolveFrom(process.cwd(), agentDir) : join(homedir(), '.pi', 'agent');
}

function expandShellValue(assigned: string): string {
  const value = assigned
    .replace(/^(["'])(.*)\1$/u, '$2')
    .replace(
      /\$\{PI_CODING_AGENT_DIR:-([^}]*)\}/u,
      (_, fallback: string) => process.env.PI_CODING_AGENT_DIR || fallback,
    )
    .replace(/\$\{HOME\}|\$HOME\b/gu, homedir());
  if (/[$`]/u.test(value)) throw new Error('PI_BIN sets PI_CODING_AGENT_DIR dynamically');
  return value;
}

function findExecutable(piBin: string): string {
  if (/[\\/]/u.test(piBin)) return resolveFrom(process.cwd(), piBin);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && isFile(join(dir, piBin))) return join(dir, piBin);
  }
  throw new Error('PI_BIN was not found on PATH');
}

/** An in-place upgrade keeps the path; the package version tells it apart. */
function addOwningPackage(parts: Set<string>, file: string): void {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (!isFile(join(dir, 'package.json'))) continue;
    addFile(parts, join(dir, 'package.json'));
    return;
  }
}

function readAgentSettings(file: string): { extensions: string[]; packages: unknown[] } {
  if (!existsSync(file)) return { extensions: [], packages: [] };
  let settings: { extensions?: unknown; packages?: unknown };
  try {
    settings = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // The parser's message can quote file content; keep it out of the log.
    throw new Error('Pi settings.json is not readable JSON');
  }
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  return {
    extensions: list(settings.extensions).filter((entry) => typeof entry === 'string'),
    packages: list(settings.packages),
  };
}

/**
 * Extension file or directory. A configured path that is missing throws: replacing a
 * working Pi would start one without that extension.
 */
function addExtension(parts: Set<string>, path: string): void {
  if (statSync(path).isFile()) {
    addModule(parts, path);
    return;
  }
  if (addDeclaredEntries(parts, path)) return;
  for (const entry of readdirSync(path)) {
    if (entry.startsWith('.') || entry === 'node_modules') continue;
    const child = join(path, entry);
    if (isFile(child)) {
      if (['.ts', '.js'].includes(extname(child))) addModule(parts, child);
    } else addDeclaredEntries(parts, child);
  }
}

/** Entries Pi loads for a directory: its package.json `pi.extensions`, else its index file. */
function addDeclaredEntries(parts: Set<string>, dir: string): boolean {
  const manifestFile = join(dir, 'package.json');
  if (isFile(manifestFile)) {
    const manifest = JSON.parse(addFile(parts, manifestFile).text);
    const declared: unknown[] = Array.isArray(manifest.pi?.extensions)
      ? manifest.pi.extensions
      : [];
    const entries = declared
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => resolve(dir, entry))
      .filter((entry) => existsSync(entry));
    for (const entry of entries) {
      if (isFile(entry)) addModule(parts, entry);
      else addExtension(parts, entry);
    }
    if (entries.length > 0) return true;
  }
  const index = ['index.ts', 'index.js'].map((name) => join(dir, name)).find(isFile);
  if (index) addModule(parts, index);
  return Boolean(index);
}

/** A module and the local modules it names by relative path; dependencies are not followed. */
function addModule(parts: Set<string>, entry: string): void {
  const queue = [entry];
  const visited = new Set<string>();
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (visited.has(file)) continue;
    visited.add(file);
    for (const [, literal] of addFile(parts, file).text.matchAll(RELATIVE_LITERAL)) {
      const module = resolveModule(resolve(dirname(file), literal));
      if (module && !/[\\/]node_modules[\\/]/u.test(module)) queue.push(module);
    }
  }
}

function resolveModule(path: string): string | undefined {
  const extension = extname(path);
  const candidates = [
    ...(CODE_EXTENSIONS.includes(extension)
      ? [path, `${path.slice(0, -extension.length)}${extension.replace('js', 'ts')}`]
      : []),
    ...CODE_EXTENSIONS.map((suffix) => `${path}${suffix}`),
    join(path, 'index.ts'),
    join(path, 'index.js'),
  ];
  return candidates.find(isFile);
}

function addPackage(parts: Set<string>, agentDir: string, entry: unknown): void {
  const source = typeof entry === 'string' ? entry : (entry as { source?: unknown } | null)?.source;
  if (typeof source !== 'string') return;
  // The entry carries the requested version and Pi's resource filters.
  parts.add(`package ${JSON.stringify(entry)}`);
  const local = !/^(?:npm|git|github|https?|ssh):/u.test(source.trim());
  const path = local
    ? resolveFrom(agentDir, source)
    : installedPackagePath(agentDir, source.trim());
  // Pi installs a missing npm/git package at start; the next check then sees it.
  if (!path || (!local && !existsSync(path))) return;
  const root = realpathSync(path);
  parts.add(`path ${root}`);
  if (isFile(join(root, 'package.json'))) addFile(parts, join(root, 'package.json'));
  else addExtension(parts, root);
}

function installedPackagePath(agentDir: string, source: string): string | undefined {
  if (source.startsWith('npm:')) {
    const name = source
      .slice('npm:'.length)
      .trim()
      .match(/^@?[^@]+/u)?.[0];
    return name && join(agentDir, 'npm', 'node_modules', name);
  }
  const repository = source
    .replace(/^git:(?!\/\/)/u, '')
    .replace(/^github:/u, 'github.com/')
    .replace(/^[a-z+]+:\/\//u, '')
    .match(/^(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:]([^@#]+)/u);
  return repository
    ? join(agentDir, 'git', repository[1], repository[2].replace(/\.git$/u, ''))
    : undefined;
}

function addFile(parts: Set<string>, path: string): SourceFile {
  const stat = statSync(path);
  const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  let file = sourceFiles.get(path);
  if (file?.stamp !== stamp) {
    const content = stat.size <= MAX_HASHED_BYTES ? readFileSync(path) : undefined;
    file = {
      stamp,
      digest: content
        ? createHash('sha256').update(content).digest('hex')
        : `${stat.size}:${stat.mtimeMs}`,
      text: content?.toString('utf8') ?? '',
    };
    sourceFiles.set(path, file);
  }
  parts.add(`file ${path} ${file!.digest}`);
  return file!;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** Pi's settings paths: `~`, file: URLs, absolute, or relative to the agent directory. */
function resolveFrom(base: string, path: string): string {
  const trimmed = path.trim();
  if (trimmed === '~' || trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(1));
  if (trimmed.startsWith('file:')) return fileURLToPath(trimmed);
  return isAbsolute(trimmed) ? trimmed : resolve(base, trimmed);
}
