import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, sha256File } from './git.mjs';

export const LOCK_REL = '.dsh/lock.json';

function emptyLock() {
  return { version: 1, spec: {}, test: {}, updatedAt: new Date().toISOString() };
}

export function readLock(root) {
  const abs = resolve(root, LOCK_REL);
  if (!existsSync(abs)) {
    return emptyLock();
  }
  const raw = JSON.parse(readFileSync(abs, 'utf8'));
  return {
    version: 1,
    spec: typeof raw.spec === 'object' && raw.spec !== null ? { ...raw.spec } : {},
    test: typeof raw.test === 'object' && raw.test !== null ? { ...raw.test } : {},
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

function writeLock(root, data) {
  const abs = resolve(root, LOCK_REL);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomUUID()}.tmp`;
  const next = { ...data, version: 1, updatedAt: new Date().toISOString() };
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, abs);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Locks spec or test files by storing raw-byte SHA-256 hashes in `.dsh/lock.json`.
 * Replaces the lock set for `kind` by default unless `append: true`.
 */
export function lockFiles(root, kind, files, { append = false } = {}) {
  if (kind !== 'spec' && kind !== 'test') {
    throw new Error(`Invalid lock kind "${kind}": expected "spec" or "test".`);
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`No files provided for "lock ${kind}".`);
  }
  const lock = readLock(root);
  const nextBucket = append ? { ...lock[kind] } : {};
  const lockedPaths = [];

  for (const raw of files) {
    const rel = normalizeRel(root, raw);
    const abs = resolve(root, rel);
    const digest = sha256File(abs);
    if (digest === null) {
      throw new Error(`Cannot lock missing or non-file path: ${rel}`);
    }
    nextBucket[rel] = digest;
    lockedPaths.push(rel);
  }

  lock[kind] = nextBucket;
  writeLock(root, lock);
  return { kind, count: lockedPaths.length, files: lockedPaths };
}

export function unlockFiles(root, kind = 'all') {
  const abs = resolve(root, LOCK_REL);
  if (kind === 'all') {
    rmSync(abs, { force: true });
    return { kind: 'all' };
  }
  if (kind !== 'spec' && kind !== 'test') {
    throw new Error(`Invalid unlock kind "${kind}": expected "spec", "test", or "all".`);
  }
  if (!existsSync(abs)) {
    return { kind };
  }
  const lock = readLock(root);
  lock[kind] = {};
  writeLock(root, lock);
  return { kind };
}

function matchesAllow(relPath, allowList) {
  for (const rule of allowList) {
    if (rule.endsWith('/')) {
      if (relPath.startsWith(rule)) return true;
    } else if (relPath === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic CAS check + randomized 1+1 spot-check pick:
 * 1. Verifies every locked spec & test file still matches its recorded SHA-256.
 * 2. When `allow` is provided, verifies every modified/untracked file in git status
 *    is either inside `allow` OR is an unchanged locked spec/test file.
 * 3. On PASS with non-locked changed files, picks 1 random changed file for the
 *    coordinator's 1+1 diff spot-check (1 random + 1 highest-risk chosen by coordinator).
 */
export function checkLocksAndBoundary(root, { allow = null } = {}) {
  const lock = readLock(root);
  const tampered = [];
  const validLocked = new Set();

  for (const kind of ['spec', 'test']) {
    for (const [rel, expectedHash] of Object.entries(lock[kind])) {
      const actualHash = sha256File(resolve(root, rel));
      if (actualHash !== expectedHash) {
        tampered.push({ kind, path: rel, reason: actualHash === null ? 'missing' : 'modified' });
      } else {
        validLocked.add(rel);
      }
    }
  }

  const changed = listChangedFiles(root);
  const changedPaths = [];
  const seen = new Set();
  for (const entry of changed) {
    if (!validLocked.has(entry.path) && !seen.has(entry.path)) {
      seen.add(entry.path);
      changedPaths.push(entry.path);
    }
    if ((entry.status[0] === 'R' || entry.status[1] === 'R') && entry.origPath) {
      if (!validLocked.has(entry.origPath) && !seen.has(entry.origPath)) {
        seen.add(entry.origPath);
        changedPaths.push(entry.origPath);
      }
    }
  }
  const changedNonLocked = changedPaths;

  const outOfBounds = [];
  if (allow !== null) {
    const normalizedAllow = allow.map((item) => {
      const hasTrailingSlash = item.endsWith('/') || item.endsWith('\\');
      const cleaned = hasTrailingSlash ? item.slice(0, -1) : item;
      const rel = normalizeRel(root, cleaned);
      return hasTrailingSlash ? `${rel}/` : rel;
    });
    for (const rel of changedNonLocked) {
      if (!matchesAllow(rel, normalizedAllow)) {
        outOfBounds.push(rel);
      }
    }
  }

  const ok = tampered.length === 0 && outOfBounds.length === 0;
  let randomSpotCheck = null;
  let line = 'PASS';

  if (ok) {
    if (changedNonLocked.length > 0) {
      randomSpotCheck = changedNonLocked[randomInt(changedNonLocked.length)];
      line = `PASS | RANDOM_SPOT_CHECK: ${randomSpotCheck} (1 of ${changedNonLocked.length} changed; + pick 1 highest-risk file)`;
    }
  } else {
    const parts = [];
    if (tampered.length > 0) {
      parts.push(`LOCK_TAMPERED(${tampered.map((t) => `${t.kind}:${t.path}`).join(', ')})`);
    }
    if (outOfBounds.length > 0) {
      parts.push(`OUT_OF_BOUNDS(${outOfBounds.join(', ')})`);
    }
    line = `FAIL: ${parts.join(' | ')}`;
  }

  return { ok, tampered, outOfBounds, changedNonLocked, randomSpotCheck, line };
}
