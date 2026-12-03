import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, runGit, sha256File } from './git.mjs';
import { analyzeDiffHints } from './diff-hints.mjs';
import { loadConfig } from './run.mjs';

export const LOCK_REL = '.dsh/lock.json';
export const MUST_INSPECT_REL = '.dsh/must-inspect.json';
export const DEFAULT_SLICE_BUDGET = Object.freeze({ maxFiles: 12, maxLines: 600 });

const EMPTY_DIFF_HINTS = Object.freeze({ hints: [], fileScores: [], mustInspect: [], formatted: '' });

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

function appendNormalized(root, items, target) {
  for (const raw of items) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    try {
      const rel = normalizeRel(root, raw.trim());
      if (!target.includes(rel)) target.push(rel);
    } catch { /* ignore repo-escaping external paths */ }
  }
  return target;
}

function readPersistedMustInspect(root) {
  const abs = resolve(root, MUST_INSPECT_REL);
  if (!existsSync(abs)) return [];
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.files)) return parsed.files;
  } catch { /* malformed sidecar is ignored cleanly */ }
  return [];
}

function resolveSliceBudget(root, options) {
  let configured = {};
  try {
    const cfg = loadConfig(root);
    if (cfg && typeof cfg.sliceBudget === 'object' && cfg.sliceBudget !== null) configured = cfg.sliceBudget;
  } catch { /* ignore malformed/missing config */ }
  const maxFiles = Number(options.maxFiles ?? configured.maxFiles ?? DEFAULT_SLICE_BUDGET.maxFiles);
  const maxLines = Number(options.maxLines ?? configured.maxLines ?? DEFAULT_SLICE_BUDGET.maxLines);
  return {
    maxFiles: Number.isFinite(maxFiles) ? maxFiles : DEFAULT_SLICE_BUDGET.maxFiles,
    maxLines: Number.isFinite(maxLines) ? maxLines : DEFAULT_SLICE_BUDGET.maxLines,
  };
}

/** Counts total added+deleted lines for tracked diffs and line counts of untracked text files inside `changedSet`. */
function countChangedLines(root, changedEntries, changedSet) {
  if (changedSet.size === 0) return 0;
  let total = 0;
  let diffRes = runGit(root, ['-c', 'core.quotePath=false', 'diff', 'HEAD', '--numstat', '-z']);
  if (diffRes.status !== 0) {
    diffRes = runGit(root, ['-c', 'core.quotePath=false', 'diff', '--numstat', '-z']);
  }
  if (diffRes.status === 0 && diffRes.stdout) {
    const tokens = diffRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) continue;
      const parts = token.split('\t');
      if (parts.length < 3) continue;
      const added = Number(parts[0]);
      const deleted = Number(parts[1]);
      let rel = parts.slice(2).join('\t');
      if (rel === '') {
        // Rename/copy entry in --numstat -z: "<add>\t<del>\t\0<old>\0<new>\0"
        const oldPath = tokens[i + 1] ?? '';
        const newPath = tokens[i + 2] ?? '';
        i += 2;
        rel = newPath || oldPath;
      }
      rel = rel.replaceAll('\\', '/');
      if (Number.isFinite(added) && Number.isFinite(deleted) && changedSet.has(rel)) {
        total += added + deleted;
      }
    }
  }
  for (const entry of changedEntries) {
    if (entry.status !== '??' || !changedSet.has(entry.path)) continue;
    try {
      const abs = resolve(root, entry.path);
      const stat = lstatSync(abs);
      if (!stat.isFile()) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
      if (text.length > 0) {
        total += text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      }
    } catch { /* skip unreadable files */ }
  }
  return total;
}

/**
 * Deterministic CAS check + randomized 1+1+n spot-check pick + diff volume check:
 * 1. Verifies every locked spec & test file still matches its recorded SHA-256.
 * 2. When `allow` is provided, verifies every modified/untracked file in git status
 *    is either inside `allow` OR is an unchanged locked spec/test file.
 * 3. On PASS, merges external and probe-derived must-inspect paths, picks 1 random
 *    changed file (preferring files outside must-inspect), and warns on real slice
 *    volume (`SLICE_TOO_LARGE`) or hotspot overload (`TOO_MANY_MUST_INSPECT`) without blocking.
 */
export function checkLocksAndBoundary(root, { allow = null, mustInspect = [], diffHints = true, maxFiles, maxLines } = {}) {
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

  const diffResult = (!ok || diffHints === false) ? EMPTY_DIFF_HINTS : analyzeDiffHints(root);
  const mergedMustInspect = [];
  const changedSet = new Set(changedNonLocked);
  let changedLines = 0;
  let sliceTooLarge = false;
  let tooManyMustInspect = false;

  if (ok) {
    appendNormalized(root, Array.isArray(mustInspect) ? mustInspect : [], mergedMustInspect);
    appendNormalized(root, readPersistedMustInspect(root), mergedMustInspect);
    for (const rel of diffResult.mustInspect) {
      if (changedSet.has(rel) && !mergedMustInspect.includes(rel)) mergedMustInspect.push(rel);
    }

    if (changedNonLocked.length > 0) {
      const preferred = changedNonLocked.filter((file) => !mergedMustInspect.includes(file));
      const pool = preferred.length > 0 ? preferred : changedNonLocked;
      randomSpotCheck = pool[randomInt(pool.length)];
      line = `PASS | RANDOM_SPOT_CHECK: ${randomSpotCheck} (1 of ${changedNonLocked.length} changed; + pick 1 highest-risk file)`;
    }

    const budget = resolveSliceBudget(root, { maxFiles, maxLines });
    changedLines = countChangedLines(root, changed, changedSet);
    const volumeReasons = [];
    if (budget.maxFiles > 0 && changedNonLocked.length > budget.maxFiles) {
      volumeReasons.push(`files=${changedNonLocked.length}>${budget.maxFiles}`);
    }
    if (budget.maxLines > 0 && changedLines > budget.maxLines) {
      volumeReasons.push(`lines=${changedLines}>${budget.maxLines}`);
    }
    sliceTooLarge = volumeReasons.length > 0;
    tooManyMustInspect = mergedMustInspect.length > 3;

    if (mergedMustInspect.length > 0) {
      line += ` | MUST_INSPECT(${mergedMustInspect.length}): ${mergedMustInspect.join(', ')}`;
      if (tooManyMustInspect) {
        line += ` | TOO_MANY_MUST_INSPECT(n=${mergedMustInspect.length}>3)`;
      }
    }
    if (sliceTooLarge) {
      line += ` | SLICE_TOO_LARGE(${volumeReasons.join(', ')})`;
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

  return {
    ok,
    tampered,
    outOfBounds,
    changedNonLocked,
    changedLines,
    randomSpotCheck,
    mustInspect: mergedMustInspect,
    sliceTooLarge,
    tooManyMustInspect,
    diffHints: diffResult,
    line,
  };
}
