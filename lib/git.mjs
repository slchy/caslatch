import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

/** Directories owned by caslatch runtime / upstream checkout (excluded from user write-boundary diffs). */
export const INTERNAL_PREFIXES = ['.dsh/', 'agents/.upstream/'];

export function isInternalPath(relPath) {
  return INTERNAL_PREFIXES.some((prefix) => relPath === prefix.slice(0, -1) || relPath.startsWith(prefix));
}

export function runGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export function repoRoot(cwd = process.cwd()) {
  const res = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (res.status !== 0) {
    return resolve(cwd);
  }
  return resolve(res.stdout.trim());
}

export function normalizeRel(root, rawPath) {
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const rel = relative(root, abs).replaceAll('\\', '/');
  if (rel === '' || rel === '.' || rel.startsWith('../') || rel === '..') {
    throw new Error(`Path escapes repository root: ${rawPath}`);
  }
  return rel;
}

export function sha256File(absPath) {
  if (!existsSync(absPath)) {
    return null;
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    return null;
  }
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

/**
 * Parses `git status --porcelain=v1 -z -uall` output.
 * Handles rename/copy pairs (`XY new\0old\0`) cleanly without path quoting issues.
 */
export function parseStatusZ(stdout) {
  if (!stdout) return [];
  const entries = [];
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) continue;
    const status = token.slice(0, 2);
    const path = token.slice(3).replaceAll('\\', '/');
    const x = status[0];
    const y = status[1];
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = (tokens[i] ?? '').replaceAll('\\', '/') || null;
      i += 1;
    }
    if (path) {
      entries.push(origPath ? { status, path, origPath } : { status, path });
    }
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

export function listChangedFiles(root, { includeInternal = false } = {}) {
  const res = runGit(root, ['status', '--porcelain=v1', '-z', '-uall']);
  if (res.status !== 0) {
    throw new Error(`git status failed: ${res.stderr.trim()}`);
  }
  const parsed = parseStatusZ(res.stdout);
  if (includeInternal) return parsed;
  return parsed.filter((entry) => !isInternalPath(entry.path));
}

/**
 * Deterministic workspace fingerprint covering:
 * - HEAD commit SHA (detects illicit commit/reset/checkout)
 * - Staged index diff (`git diff --cached --raw -z`)
 * - All tracked modified & untracked non-ignored files (raw bytes, excluding `.dsh/logs/`)
 * - `.dsh/lock.json` raw bytes (detects lock tampering during read-only audits)
 */
export function workspaceSnapshot(root) {
  const hash = createHash('sha256');

  const head = runGit(root, ['rev-parse', 'HEAD']);
  hash.update(`HEAD:${head.status === 0 ? head.stdout.trim() : 'NONE'}\0`);

  const staged = runGit(root, ['diff', '--cached', '--raw', '-z']);
  hash.update(`STAGED:${staged.status === 0 ? staged.stdout : ''}\0`);

  const entries = listChangedFiles(root, { includeInternal: true });
  for (const entry of entries) {
    if (entry.path === '.dsh/logs' || entry.path.startsWith('.dsh/logs/')) {
      continue;
    }
    if (entry.path === 'agents/.upstream' || entry.path.startsWith('agents/.upstream/')) {
      continue;
    }
    const abs = resolve(root, entry.path);
    const fileHash = sha256File(abs) ?? 'MISSING_OR_DIR';
    hash.update(`FILE:${entry.status}:${entry.path}:${fileHash}\0`);
  }

  // Always include lock file explicitly even though `.dsh/` is gitignored.
  const lockHash = sha256File(resolve(root, '.dsh/lock.json')) ?? 'NO_LOCK';
  hash.update(`LOCK:${lockHash}\0`);

  return hash.digest('hex');
}
