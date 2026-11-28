import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runHeterogeneousAudit } from '../lib/audit.mjs';
import { lockFiles } from '../lib/lock.mjs';

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'caslatch-audit-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@caslatch.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Caslatch Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, '.gitignore'), '.dsh/\nagents/.upstream/\n', 'utf8');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/app.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function writeFakeAuditor(dir, body) {
  const scriptPath = join(dir, 'fake-auditor.mjs');
  writeFileSync(scriptPath, body, 'utf8');
  return scriptPath;
}

test('Iron Law #1: blocks same model id (case-insensitive) without spawning auditor', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    const sentinel = join(helperDir, 'ran.txt');
    const fake = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(sentinel)}, 'RAN');
console.log('AUDIT: PASS\\nISSUES: 无');`,
    );

    const res = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'DeepSeek-Flash',
      model: 'deepseek-flash',
      cmd: process.execPath,
      cmdArgs: [fake],
    });
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'BLOCK');
    assert.equal(existsSync(sentinel), false, 'auditor must not run when model mutex fails');
    assert.match(res.text, /Model-id mutex violated/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('Clean read-only PASS and BLOCK verdicts write isolated full reports', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    const passFake = writeFakeAuditor(
      helperDir,
      `console.log('Detailed reasoning line.\\nAUDIT: PASS\\nISSUES: 无');`,
    );
    const r1 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [passFake, '{{model}}', '{{stage}}'],
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.verdict, 'PASS');
    assert.equal(r1.snapshotClean, true);
    assert.match(r1.text, /^AUDIT: PASS\nMODEL: grok-4\.7-xhigh-fast \(author: deepseek-flash\)\nSNAPSHOT: CLEAN\nISSUES: 无\nREPORT: \.dsh\/logs\/audit-gate2-/);
    assert.match(readFileSync(join(repo, r1.reportRel), 'utf8'), /Detailed reasoning line/);

    const blockFake = writeFakeAuditor(
      helperDir,
      `console.log('AUDIT: BLOCK\\nISSUES:\\n- [High] src/app.js:1 race condition\\n- [Med] src/app.js:1 missing guard');`,
    );
    const r2 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [blockFake],
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.verdict, 'BLOCK');
    assert.equal(r2.snapshotClean, true);
    assert.notEqual(r1.reportRel, r2.reportRel, 'each audit must have its own unique report file');
    assert.match(r2.text, /\[High\] src\/app\.js:1 race condition/);
    assert.match(r2.text, /\[Med\] src\/app\.js:1 missing guard/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('Iron Law #3: forces SNAPSHOT: DIRTY and AUDIT: BLOCK on tracked, untracked, or lock.json writes', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    // 1. Modifies tracked file
    const dirtyTracked = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync('src/app.js', 'export const x = 999;\\n');
console.log('AUDIT: PASS\\nISSUES: 无');`,
    );
    const r1 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [dirtyTracked],
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.verdict, 'BLOCK');
    assert.equal(r1.snapshotClean, false);
    assert.match(r1.text, /SNAPSHOT: DIRTY/);

    // Reset tracked file
    execFileSync('git', ['checkout', '--', 'src/app.js'], { cwd: repo, stdio: 'ignore' });

    // 2. Creates untracked file
    const dirtyUntracked = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync('stray.txt', 'sneaky');
console.log('AUDIT: PASS\\nISSUES: 无');`,
    );
    const r2 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [dirtyUntracked],
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.snapshotClean, false);
    rmSync(join(repo, 'stray.txt'), { force: true });

    // 3. Tampers with gitignored .dsh/lock.json
    lockFiles(repo, 'spec', ['src/app.js']);
    const dirtyLock = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync('.dsh/lock.json', '{"version":1,"spec":{},"test":{}}\\n');
console.log('AUDIT: PASS\\nISSUES: 无');`,
    );
    const r3 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [dirtyLock],
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.snapshotClean, false);
    assert.match(r3.text, /SNAPSHOT: DIRTY/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('fails closed when auditor omits verdict or exits non-zero', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    const noVerdict = writeFakeAuditor(helperDir, `console.log('looks fine to me');`);
    const r1 = runHeterogeneousAudit(repo, {
      stage: 'gate1',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [noVerdict],
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.verdict, 'BLOCK');
    assert.match(r1.text, /omitted structured/);

    const crash = writeFakeAuditor(helperDir, `console.error('quota exceeded'); process.exit(1);`);
    const r2 = runHeterogeneousAudit(repo, {
      stage: 'gate1',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [crash],
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.verdict, 'BLOCK');
    assert.match(r2.text, /quota exceeded/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('Fallback to isolated read-only dsh on quota exhaustion (and still catches dirty writes)', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fallback-'));
  try {
    const quotaFail = writeFakeAuditor(helperDir, `console.error('429 quota exhausted'); process.exit(1);`);
    const cleanDsh = join(helperDir, 'fake-dsh-clean.mjs');
    writeFileSync(
      cleanDsh,
      `import { readFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
if (!stdin.includes('READ-ONLY')) process.exit(2);
console.log('AUDIT: PASS\\nISSUES: 无');`,
      'utf8',
    );

    const rPass = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [quotaFail],
      fallback: 'dsh',
      fallbackCmd: process.execPath,
      fallbackArgs: [cleanDsh],
    });
    assert.equal(rPass.ok, true);
    assert.equal(rPass.verdict, 'PASS');
    assert.equal(rPass.fallbackMode, 'dsh');
    assert.match(rPass.text, /MODE: FALLBACK-DSH \(grok-4\.7-xhigh-fast unavailable:/);
    assert.match(rPass.text, /SNAPSHOT: CLEAN/);

    // Dirty write during fallback dsh must still be blocked!
    const dirtyDsh = join(helperDir, 'fake-dsh-dirty.mjs');
    writeFileSync(
      dirtyDsh,
      `import { writeFileSync } from 'node:fs';
writeFileSync('src/app.js', 'export const x = 777;\\n');
console.log('AUDIT: PASS\\nISSUES: 无');`,
      'utf8',
    );
    const rDirty = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [quotaFail],
      fallback: 'dsh',
      fallbackCmd: process.execPath,
      fallbackArgs: [dirtyDsh],
    });
    assert.equal(rDirty.ok, false);
    assert.equal(rDirty.verdict, 'BLOCK');
    assert.equal(rDirty.snapshotClean, false);
    assert.match(rDirty.text, /SNAPSHOT: DIRTY/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('Fallback to coordinator handoff, direct fallbackNow, unconfigured tool, and NEVER fallback on real BLOCK', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fallback2-'));
  try {
    const quotaFail = writeFakeAuditor(helperDir, `console.error('quota exceeded'); process.exit(1);`);
    const rCoord = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [quotaFail],
      fallback: 'coordinator',
    });
    assert.equal(rCoord.ok, false);
    assert.equal(rCoord.verdict, 'FALLBACK_COORDINATOR');
    assert.equal(rCoord.fallbackMode, 'coordinator');
    assert.match(rCoord.text, /^AUDIT: FALLBACK_COORDINATOR\nMODE: FALLBACK-COORDINATOR/);
    assert.ok(existsSync(join(repo, rCoord.reportRel)));

    // Direct fallbackNow skips primary auditor completely (sentinel untouched)
    const sentinel = join(helperDir, 'primary-ran.txt');
    const primaryWithSentinel = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(sentinel)}, 'RAN');
console.log('AUDIT: PASS\\nISSUES: 无');`,
    );
    const rDirect = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [primaryWithSentinel],
      fallbackNow: 'coordinator',
    });
    assert.equal(rDirect.verdict, 'FALLBACK_COORDINATOR');
    assert.equal(existsSync(sentinel), false);

    // Unconfigured heterogeneous tool ("none") routes automatically to fallback
    const cleanDsh = join(helperDir, 'dsh-ok.mjs');
    writeFileSync(cleanDsh, `console.log('AUDIT: PASS\\nISSUES: 无');`, 'utf8');
    const rNoHetero = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      auditor: 'none',
      model: '',
      fallback: 'dsh',
      fallbackCmd: process.execPath,
      fallbackArgs: [cleanDsh],
    });
    assert.equal(rNoHetero.ok, true);
    assert.match(rNoHetero.text, /MODE: FALLBACK-DSH \(no heterogeneous auditor configured\)/);

    // Real code BLOCK from primary MUST NOT fall back to passing dsh
    const realBlock = writeFakeAuditor(
      helperDir,
      `console.log('AUDIT: BLOCK\\nISSUES:\\n- [High] src/app.js:1 real bug');`,
    );
    const rRealBlock = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [realBlock],
      fallback: 'dsh',
      fallbackCmd: process.execPath,
      fallbackArgs: [cleanDsh],
    });
    assert.equal(rRealBlock.ok, false);
    assert.equal(rRealBlock.verdict, 'BLOCK');
    assert.equal(rRealBlock.fallbackMode, undefined);
    assert.match(rRealBlock.text, /real bug/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});
