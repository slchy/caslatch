import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkLocksAndBoundary, lockFiles, unlockFiles } from '../lib/lock.mjs';

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'caslatch-lock-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@caslatch.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Caslatch Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, '.gitignore'), '.dsh/\nagents/.upstream/\n', 'utf8');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'src/a.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(dir, 'src/b.js'), 'export const b = 2;\n', 'utf8');
  writeFileSync(join(dir, 'docs/spec.md'), '# S1: a returns 1\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('lock spec/test + Batch 2 allow check + random spot-check pick', () => {
  const repo = makeTempRepo();
  try {
    // Untracked spec and test files simulate uncommitted slice work.
    writeFileSync(join(repo, 'docs/slice.md'), 'S1: add feature\n', 'utf8');
    const lockSpec = lockFiles(repo, 'spec', ['docs/slice.md']);
    assert.equal(lockSpec.count, 1);

    writeFileSync(join(repo, 'tests/slice.test.js'), 'assert(true);\n', 'utf8');
    const lockTest = lockFiles(repo, 'test', ['tests/slice.test.js']);
    assert.equal(lockTest.count, 1);

    // Batch 2 modifies src/a.js within allow list; locked spec & test remain untouched.
    writeFileSync(join(repo, 'src/a.js'), 'export const a = 42;\n', 'utf8');
    const res = checkLocksAndBoundary(repo, { allow: ['src/a.js'] });
    assert.equal(res.ok, true);
    assert.deepEqual(res.tampered, []);
    assert.deepEqual(res.outOfBounds, []);
    assert.deepEqual(res.changedNonLocked, ['src/a.js']);
    assert.equal(res.randomSpotCheck, 'src/a.js');
    assert.match(res.line, /^PASS \| RANDOM_SPOT_CHECK: src\/a\.js \(1 of 1 changed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('detects spec/test lock tampering (modified and deleted)', () => {
  const repo = makeTempRepo();
  try {
    lockFiles(repo, 'spec', ['docs/spec.md']);
    writeFileSync(join(repo, 'tests/t.js'), 'test();\n', 'utf8');
    lockFiles(repo, 'test', ['tests/t.js']);

    // Modify spec and delete test
    writeFileSync(join(repo, 'docs/spec.md'), '# TAMPERED\n', 'utf8');
    unlinkSync(join(repo, 'tests/t.js'));

    const res = checkLocksAndBoundary(repo, { allow: ['docs/spec.md', 'tests/t.js'] });
    assert.equal(res.ok, false);
    assert.equal(res.tampered.length, 2);
    assert.match(res.line, /^FAIL: LOCK_TAMPERED\(spec:docs\/spec\.md, test:tests\/t\.js\)/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('detects out-of-bounds edits, directory prefixes, and rename escape', () => {
  const repo = makeTempRepo();
  try {
    mkdirSync(join(repo, 'src/feat'), { recursive: true });
    writeFileSync(join(repo, 'src/feat/x.js'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(repo, 'src/b.js'), 'export const b = 99;\n', 'utf8');

    const fail = checkLocksAndBoundary(repo, { allow: ['src/feat/'] });
    assert.equal(fail.ok, false);
    assert.deepEqual(fail.outOfBounds, ['src/b.js']);
    assert.match(fail.line, /^FAIL: OUT_OF_BOUNDS\(src\/b\.js\)/);

    // Revert src/b.js -> dir prefix passes
    execFileSync('git', ['checkout', '--', 'src/b.js'], { cwd: repo, stdio: 'ignore' });
    const pass = checkLocksAndBoundary(repo, { allow: ['src/feat/'] });
    assert.equal(pass.ok, true);
    assert.equal(pass.randomSpotCheck, 'src/feat/x.js');

    // Rename escape: moving forbidden src/b.js into allowed src/feat/b.js must be caught
    execFileSync('git', ['mv', 'src/b.js', 'src/feat/b.js'], { cwd: repo, stdio: 'ignore' });
    const renameCheck = checkLocksAndBoundary(repo, { allow: ['src/feat/'] });
    assert.equal(renameCheck.ok, false);
    assert.ok(renameCheck.outOfBounds.includes('src/b.js'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('supports append, unlock, and rejects repo-escaping paths', () => {
  const repo = makeTempRepo();
  try {
    lockFiles(repo, 'spec', ['docs/spec.md']);
    writeFileSync(join(repo, 'docs/spec2.md'), '# S2\n', 'utf8');
    lockFiles(repo, 'spec', ['docs/spec2.md'], { append: true });

    writeFileSync(join(repo, 'docs/spec.md'), 'changed\n', 'utf8');
    assert.equal(checkLocksAndBoundary(repo).ok, false);

    unlockFiles(repo, 'spec');
    assert.equal(checkLocksAndBoundary(repo).ok, true);

    assert.throws(() => lockFiles(repo, 'spec', ['../outside.md']), /escapes repository root/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
