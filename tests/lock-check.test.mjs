import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../lib/cli.mjs';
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

test('probe-derived must-inspect files are surfaced without blocking and are avoided by the random check', () => {
  const repo = makeTempRepo();
  try {
    writeFileSync(join(repo, 'src/hot.js'), Array.from({ length: 5 }, (_, i) => `const value${i} = input ?? '';`).join('\n') + '\n', 'utf8');
    writeFileSync(join(repo, 'src/cool.js'), 'export const cool = 3;\n', 'utf8');

    const res = checkLocksAndBoundary(repo);

    assert.equal(res.ok, true);
    assert.deepEqual(res.diffHints.mustInspect, ['src/hot.js']);
    assert.deepEqual(res.mustInspect, ['src/hot.js']);
    assert.equal(res.randomSpotCheck, 'src/cool.js');
    assert.match(res.line, /\| MUST_INSPECT\(1\): src\/hot\.js/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('merges and deduplicates explicit and persisted MUST_INSPECT paths in both supported JSON forms', () => {
  const repo = makeTempRepo();
  try {
    mkdirSync(join(repo, '.dsh'), { recursive: true });
    writeFileSync(join(repo, '.dsh/must-inspect.json'), JSON.stringify(['src/external.js', 'src/from-file.js']), 'utf8');
    const arrayResult = checkLocksAndBoundary(repo, {
      mustInspect: ['src\\external.js', 'src/external.js'],
      diffHints: false,
    });
    assert.deepEqual(arrayResult.mustInspect, ['src/external.js', 'src/from-file.js']);
    assert.equal(arrayResult.diffHints.hints.length, 0);

    writeFileSync(join(repo, '.dsh/must-inspect.json'), JSON.stringify({ files: ['src/from-file.js', 'src/object-file.js'] }), 'utf8');
    const objectResult = checkLocksAndBoundary(repo, {
      mustInspect: ['src/external.js', 'src/object-file.js'],
      diffHints: false,
    });
    assert.deepEqual(objectResult.mustInspect, ['src/external.js', 'src/object-file.js', 'src/from-file.js']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('filters locked spec and test files out of probe-derived must-inspect paths', () => {
  const repo = makeTempRepo();
  try {
    writeFileSync(join(repo, 'docs/slice-spec.js'), Array.from({ length: 5 }, (_, i) => `const specValue${i} = input ?? '';`).join('\n') + '\n', 'utf8');
    writeFileSync(join(repo, 'tests/slice.test.js'), Array.from({ length: 5 }, (_, i) => `const value${i} = input ?? '';`).join('\n') + '\n', 'utf8');
    lockFiles(repo, 'spec', ['docs/slice-spec.js']);
    lockFiles(repo, 'test', ['tests/slice.test.js']);

    const res = checkLocksAndBoundary(repo);

    assert.equal(res.ok, true);
    assert.deepEqual(res.tampered, []);
    assert.ok(res.diffHints.mustInspect.includes('docs/slice-spec.js'));
    assert.ok(res.diffHints.mustInspect.includes('tests/slice.test.js'));
    assert.ok(!res.mustInspect.includes('docs/slice-spec.js'));
    assert.ok(!res.mustInspect.includes('tests/slice.test.js'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('marks more than three merged must-inspect paths as TOO_MANY_MUST_INSPECT without conflating slice volume', () => {
  const repo = makeTempRepo();
  try {
    const mustInspect = ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'];
    const res = checkLocksAndBoundary(repo, { mustInspect, diffHints: false });

    assert.equal(res.ok, true);
    assert.equal(res.tooManyMustInspect, true);
    assert.equal(res.sliceTooLarge, false);
    assert.deepEqual(res.mustInspect, mustInspect);
    assert.match(res.line, /\| TOO_MANY_MUST_INSPECT\(n=4>3\)/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('flags real diff volume as SLICE_TOO_LARGE even when n=0 clean files have zero hints', () => {
  const repo = makeTempRepo();
  try {
    for (let i = 0; i < 15; i += 1) {
      writeFileSync(join(repo, `src/clean-${i}.js`), `export const f${i} = ${i};\n`, 'utf8');
    }
    const manyFiles = checkLocksAndBoundary(repo);
    assert.equal(manyFiles.ok, true);
    assert.deepEqual(manyFiles.mustInspect, []);
    assert.equal(manyFiles.sliceTooLarge, true);
    assert.equal(manyFiles.tooManyMustInspect, false);
    assert.match(manyFiles.line, /\| SLICE_TOO_LARGE\(files=15>12\)/);

    // Custom sliceBudget override in agents/caslatch.json raises limits
    mkdirSync(join(repo, 'agents'), { recursive: true });
    writeFileSync(join(repo, 'agents/caslatch.json'), JSON.stringify({ sliceBudget: { maxFiles: 20, maxLines: 1000 } }), 'utf8');
    const withinBudget = checkLocksAndBoundary(repo);
    assert.equal(withinBudget.sliceTooLarge, false);

    // Single clean file with 650 lines triggers lines budget
    const bigRepo = makeTempRepo();
    try {
      const body = Array.from({ length: 650 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';
      writeFileSync(join(bigRepo, 'src/big.js'), body, 'utf8');
      const manyLines = checkLocksAndBoundary(bigRepo);
      assert.equal(manyLines.ok, true);
      assert.deepEqual(manyLines.mustInspect, []);
      assert.equal(manyLines.changedLines, 650);
      assert.equal(manyLines.sliceTooLarge, true);
      assert.match(manyLines.line, /\| SLICE_TOO_LARGE\(lines=650>600\)/);
    } finally {
      rmSync(bigRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI check accepts --must-inspect and --no-diff-hints together', () => {
  const repo = makeTempRepo();
  const output = [];
  const originalLog = console.log;
  try {
    console.log = (...args) => output.push(args.join(' '));

    const status = main(['check', '--must-inspect', 'src/a.js', '--no-diff-hints'], repo);

    assert.equal(status, 0);
    assert.match(output.join('\n'), /MUST_INSPECT\(1\): src\/a\.js/);
  } finally {
    console.log = originalLog;
    rmSync(repo, { recursive: true, force: true });
  }
});
