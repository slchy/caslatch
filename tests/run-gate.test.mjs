import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runConfiguredGates, runLoggedCommand, spawnCrossPlatform } from '../lib/run.mjs';

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'caslatch-run-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('runLoggedCommand writes full logs and returns 1-line PASS/FAIL summary', () => {
  const repo = makeTempRepo();
  try {
    const pass = runLoggedCommand(repo, 'ok-step', process.execPath, ['-e', 'console.log("hello gate")']);
    assert.equal(pass.ok, true);
    assert.equal(pass.logRel, '.dsh/logs/ok-step.log');
    assert.match(pass.line, /^PASS \(ok-step, \d+ms, log: \.dsh\/logs\/ok-step\.log\)$/);
    assert.ok(existsSync(join(repo, pass.logRel)));
    assert.match(readFileSync(join(repo, pass.logRel), 'utf8'), /hello gate/);

    const fail = runLoggedCommand(repo, 'bad-step', process.execPath, [
      '-e',
      'console.error("AssertionError: expected 1 to equal 2"); process.exit(1);',
    ]);
    assert.equal(fail.ok, false);
    assert.equal(fail.exitCode, 1);
    assert.match(fail.line, /^FAIL \(bad-step, exit=1, log: \.dsh\/logs\/bad-step\.log\) \| AssertionError:/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runConfiguredGates supports stop-on-fail, keepGoing, and only filter', () => {
  const repo = makeTempRepo();
  try {
    mkdirSync(join(repo, 'agents'), { recursive: true });
    writeFileSync(
      join(repo, 'agents/caslatch.json'),
      JSON.stringify({
        gates: [
          { name: 'g1', cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
          { name: 'g2', cmd: process.execPath, args: ['-e', 'console.error("FAIL: boom"); process.exit(1)'] },
          { name: 'g3', cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
        ],
      }),
      'utf8',
    );

    const stopOnFail = runConfiguredGates(repo);
    assert.equal(stopOnFail.ok, false);
    assert.equal(stopOnFail.results.length, 2);
    assert.equal(stopOnFail.summary, 'GATES: FAIL (g2)');

    const keepGoing = runConfiguredGates(repo, { keepGoing: true });
    assert.equal(keepGoing.ok, false);
    assert.equal(keepGoing.results.length, 3);
    assert.equal(keepGoing.results[2].ok, true);

    const onlyPass = runConfiguredGates(repo, { only: ['g1', 'g3'] });
    assert.equal(onlyPass.ok, true);
    assert.equal(onlyPass.results.length, 2);
    assert.equal(onlyPass.summary, 'GATES: PASS (2/2)');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('spawnCrossPlatform invokes npm (.cmd on Windows) without DEP0190 or space issues', () => {
  const res = spawnCrossPlatform('npm', ['--version'], { encoding: 'utf8' });
  assert.equal(res.error, undefined);
  assert.equal(res.status, 0);
  assert.match((res.stdout ?? '').trim(), /^\d+\.\d+\.\d+/);
});
