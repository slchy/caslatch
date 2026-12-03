import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildAuditPrompt,
  buildStaticCodexPayload,
  DEFAULT_AUDITOR_MODEL,
  DEFAULT_AUDITOR_TOOL,
  DEFAULT_AUDIT_TIMEOUT_MS,
  DEFAULT_REASONING_EFFORT,
  parseAuditorOutput,
  resolveCodexFromExtensionsDir,
  resolveCursorAgentFromDir,
  runHeterogeneousAudit,
} from '../lib/audit.mjs';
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
console.log('AUDIT: PASS\\nFINDINGS: 无\\nREDUCE: 无');`,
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
      `console.log('Detailed reasoning line.\\nAUDIT: PASS\\nFINDINGS: 无\\nREDUCE: 无');`,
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
    assert.match(r1.text, /^AUDIT: PASS\nMODEL: grok-4\.7-xhigh-fast \(author: deepseek-flash\)\nSNAPSHOT: CLEAN\nFINDINGS: 无\nREDUCE: 无\nREPORT: \.dsh\/logs\/audit-gate2-/);
    assert.match(readFileSync(join(repo, r1.reportRel), 'utf8'), /Detailed reasoning line/);

    const blockFake = writeFakeAuditor(
      helperDir,
      `console.log('AUDIT: BLOCK\\nISSUES:\\n- [High] src/app.js:1 race condition\\n- [Med] src/app.js:1 missing guard\\nREDUCE: Remove redundant compatibility branch');`,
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
    const dirtyTracked = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync('src/app.js', 'export const x = 999;\\n');
console.log('AUDIT: PASS\\nSNAPSHOT: clean\\nFINDINGS: 无\\nREDUCE: 无');`,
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

    execFileSync('git', ['checkout', '--', 'src/app.js'], { cwd: repo, stdio: 'ignore' });

    const dirtyUntracked = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync('stray.txt', 'sneaky');
process.exit(1);`,
    );
    const r2 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [dirtyUntracked],
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.verdict, 'BLOCK', 'dirty snapshot must always BLOCK even on non-zero exit');
    assert.equal(r2.snapshotClean, false);
    rmSync(join(repo, 'stray.txt'), { force: true });

    lockFiles(repo, 'spec', ['src/app.js']);
    const dirtyLock = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync('.dsh/lock.json', '{"version":1,"spec":{},"test":{}}\\n');
console.log('AUDIT: PASS\\nFINDINGS: 无\\nREDUCE: 无');`,
    );
    const r3 = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [dirtyLock],
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.verdict, 'BLOCK');
    assert.equal(r3.snapshotClean, false);
    assert.match(r3.text, /SNAPSHOT: DIRTY/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('returns UNAVAILABLE when unconfigured, missing binary, or non-zero without verdict; BLOCK when exit 0 omits verdict', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    // 1. Unconfigured auditor
    const unconfigured = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      auditor: 'none',
      model: '',
    });
    assert.equal(unconfigured.ok, false);
    assert.equal(unconfigured.verdict, 'UNAVAILABLE');
    assert.match(unconfigured.text, /^AUDIT: UNAVAILABLE\n/);

    // 2. Non-zero exit with no structured verdict (e.g. quota/auth/network) -> UNAVAILABLE
    const crash = writeFakeAuditor(helperDir, `console.error('quota exceeded'); process.exit(1);`);
    const rCrash = runHeterogeneousAudit(repo, {
      stage: 'gate1',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [crash],
    });
    assert.equal(rCrash.ok, false);
    assert.equal(rCrash.verdict, 'UNAVAILABLE');
    assert.equal(rCrash.snapshotClean, true);
    assert.match(rCrash.text, /^AUDIT: UNAVAILABLE\n/);
    assert.match(rCrash.text, /quota exceeded/);

    // 3. Missing executable -> UNAVAILABLE
    const rMissing = runHeterogeneousAudit(repo, {
      stage: 'gate1',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: 'caslatch-nonexistent-auditor-binary-xyz',
      cmdArgs: [],
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.verdict, 'UNAVAILABLE');
    assert.match(rMissing.text, /^AUDIT: UNAVAILABLE\n/);

    // 4. Exit 0 without structured AUDIT line -> fail-closed BLOCK
    const noVerdict = writeFakeAuditor(helperDir, `console.log('looks fine to me');`);
    const rNoVerdict = runHeterogeneousAudit(repo, {
      stage: 'gate1',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [noVerdict],
    });
    assert.equal(rNoVerdict.ok, false);
    assert.equal(rNoVerdict.verdict, 'BLOCK');
    assert.match(rNoVerdict.text, /omitted structured/);

    // 5. Auditor receives immediate EOF on stdin and verbatim multi-line prompt with pipes
    const stdinReader = writeFakeAuditor(
      helperDir,
      `import { readFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
const prompt = process.argv[2] ?? '';
if (stdin !== '' || !prompt.includes('AUDIT: PASS | BLOCK')) process.exit(2);
console.log('AUDIT: PASS\\nFINDINGS: 无\\nREDUCE: 无');`,
    );
    const rStdin = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [stdinReader, '{{prompt}}'],
    });
    assert.equal(rStdin.ok, true);
    assert.equal(rStdin.verdict, 'PASS');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('parseAuditorOutput parses FINDINGS, REDUCE, OBSERVATIONS, and keeps legacy ISSUES', () => {
  const parsed = parseAuditorOutput([
    'AUDIT: BLOCK',
    'FINDINGS:',
    '- [HIGH] src/a.js:1 — concrete race',
    '* [med] src/b.js:2 — missing guard',
    '- 无',
    'OBSERVATIONS:',
    '- pre-existing background issue',
    'REDUCE:',
    '- remove compatibility branch',
    'REPORT: .dsh/logs/x.md',
  ].join('\n'));
  assert.equal(parsed.verdict, 'BLOCK');
  assert.deepEqual(parsed.findings, [
    '[HIGH] src/a.js:1 — concrete race',
    '[med] src/b.js:2 — missing guard',
  ]);
  assert.deepEqual(parsed.issues, parsed.findings);
  assert.equal(parsed.reduce, 'remove compatibility branch');
  assert.deepEqual(parsed.observations, ['pre-existing background issue']);

  const legacy = parseAuditorOutput('AUDIT: PASS\nISSUES: 无\nREDUCE: 无');
  assert.equal(legacy.verdict, 'PASS');
  assert.deepEqual(legacy.findings, []);
  assert.equal(legacy.reduce, '无');

  const missing = parseAuditorOutput('AUDIT: PASS\nFINDINGS: 无');
  assert.equal(missing.reduce, null);
  assert.deepEqual(missing.observations, []);

  const multiReduce = parseAuditorOutput([
    'AUDIT: PASS',
    'FINDINGS: 无',
    'REDUCE:',
    '- drop wrapper A',
    '- delete compat branch B',
  ].join('\n'));
  assert.equal(multiReduce.reduce, 'drop wrapper A ; delete compat branch B');

  const nextLineReduce = parseAuditorOutput('AUDIT: PASS\nFINDINGS: 无\nREDUCE:\n无');
  assert.equal(nextLineReduce.reduce, '无');

  const dashReduce = parseAuditorOutput('AUDIT: PASS\nFINDINGS: 无\nREDUCE:\n- —');
  assert.equal(dashReduce.reduce, null);
});

test('buildAuditPrompt states the audit contract and attaches contract + DIFF_HINTS navigation', () => {
  const prompt = buildAuditPrompt({
    stage: 'gate2',
    specRel: 'docs/spec.md',
    contractRel: 'ARCH_CONTRACT.md',
    changed: [{ status: ' M', path: 'src/a.js' }],
    diffHintsText: 'DIFF_HINTS (navigation only)\nsrc/a.js:1 [ESCAPE] value as any',
  });
  assert.match(prompt, /READ-ONLY/i);
  assert.match(prompt, /IRON LAWS/i);
  assert.match(prompt, /verify it against the original source/i);
  assert.match(prompt, /reporting a hint directly as a finding invalidates the audit/i);
  assert.match(prompt, /Judge only lines touched by this diff/i);
  assert.match(prompt, /OBSERVATIONS/);
  assert.match(prompt, /No HIGH finding without a concrete trigger/i);
  assert.match(prompt, /interleaving sequence or crash-point trace/i);
  assert.match(prompt, /Masking/i);
  assert.match(prompt, /Zero-semantics forwarding wrapper/i);
  assert.match(prompt, /Reinventing an existing repo capability/i);
  assert.match(prompt, /Out-of-scope changes or formatting noise/i);
  assert.match(prompt, /concurrency/i);
  assert.match(prompt, /security/i);
  assert.match(prompt, /state machines/i);
  assert.match(prompt, /persistence atomicity/i);
  assert.match(prompt, /REDUCE:/);
  assert.match(prompt, /AUDIT_INCOMPLETE/);
  assert.match(prompt, /AUDIT: PASS \| BLOCK/);
  assert.match(prompt, /FINDINGS:/);
  assert.match(prompt, /ARCH_CONTRACT\.md/);
  assert.match(prompt, /DIFF_HINTS \(navigation only/i);
  assert.ok(!buildAuditPrompt({ stage: 'x', customPrompt: 'ONLY_MY_FOCUS' }).includes('Masking:'));
});

test('buildStaticCodexPayload attaches ARCH CONTRACT content within budget', () => {
  const repo = makeTempRepo();
  try {
    writeFileSync(join(repo, 'ARCH_CONTRACT.md'), 'CONTRACT-MARKER: keep seams explicit\n', 'utf8');
    const payload = buildStaticCodexPayload(repo, {
      basePrompt: 'BASE PROMPT',
      specRel: null,
      contractRel: 'ARCH_CONTRACT.md',
      changed: [],
    });
    assert.match(payload, /BASE PROMPT/);
    assert.match(payload, /ARCH CONTRACT: ARCH_CONTRACT\.md/);
    assert.match(payload, /CONTRACT-MARKER/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('missing REDUCE fails closed as AUDIT_INCOMPLETE even when the auditor says PASS', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    const noReduce = writeFakeAuditor(helperDir, `console.log('AUDIT: PASS\\nFINDINGS: 无');`);
    const res = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [noReduce],
    });
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'BLOCK');
    assert.equal(res.auditIncomplete, true);
    assert.equal(res.reduce, null);
    assert.match(res.text, /^AUDIT: BLOCK\n/);
    assert.match(res.text, /FINDINGS: \[High\] AUDIT_INCOMPLETE: missing required REDUCE: field/);
    assert.match(res.text, /REDUCE: MISSING \(AUDIT_INCOMPLETE\)/);
    assert.match(readFileSync(join(repo, res.reportRel), 'utf8'), /- Verdict: BLOCK/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('auto-detects ARCH_CONTRACT.md and injects DIFF_HINTS unless disabled', () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-fake-'));
  try {
    writeFileSync(join(repo, 'ARCH_CONTRACT.md'), '# Contract\n', 'utf8');
    writeFileSync(join(repo, 'src/hot.js'), Array.from({ length: 5 }, (_, i) => `const v${i} = input ?? '';`).join('\n') + '\n', 'utf8');
    const dump = join(helperDir, 'prompt.txt');
    const capture = writeFakeAuditor(
      helperDir,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(dump)}, process.argv[2] ?? '');
console.log('AUDIT: PASS\\nFINDINGS: 无\\nREDUCE: 无');`,
    );
    const res = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      cmd: process.execPath,
      cmdArgs: [capture, '{{prompt}}'],
    });
    assert.equal(res.verdict, 'PASS');
    const prompt = readFileSync(dump, 'utf8');
    assert.match(prompt, /ARCH CONTRACT \(read-only reference\): ARCH_CONTRACT\.md/);
    assert.match(prompt, /src\/hot\.js:1 \[SPIKE\]/);

    const disabled = runHeterogeneousAudit(repo, {
      stage: 'gate2',
      authorModel: 'deepseek-flash',
      model: 'grok-4.7-xhigh-fast',
      contract: '',
      diffHints: false,
      cmd: process.execPath,
      cmdArgs: [capture, '{{prompt}}'],
    });
    assert.equal(disabled.verdict, 'PASS');
    const disabledPrompt = readFileSync(dump, 'utf8');
    assert.doesNotMatch(disabledPrompt, /ARCH CONTRACT \(read-only reference\)/);
    assert.doesNotMatch(disabledPrompt, /src\/hot\.js:1 \[SPIKE\]/);

    assert.throws(
      () => runHeterogeneousAudit(repo, {
        stage: 'gate2',
        authorModel: 'deepseek-flash',
        model: 'grok-4.7-xhigh-fast',
        contract: '../outside.md',
        cmd: process.execPath,
        cmdArgs: [capture, '{{prompt}}'],
      }),
      /escapes repository root/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('defaults audit tool to codex (gpt-6.2-sol, xhigh, 600s) and resolves bundled Windows launchers', () => {
  assert.equal(DEFAULT_AUDITOR_TOOL, 'codex');
  assert.equal(DEFAULT_AUDITOR_MODEL, 'gpt-6.2-sol');
  assert.equal(DEFAULT_REASONING_EFFORT, 'xhigh');
  assert.equal(DEFAULT_AUDIT_TIMEOUT_MS, 600_000);
  const base = mkdtempSync(join(tmpdir(), 'caslatch-cursor-'));
  try {
    const older = join(base, 'versions', '2026.10.05-aaaa111');
    const newer = join(base, 'versions', '2026.11.22-e9042b2');
    const incomplete = join(base, 'versions', '2026.12.01-ffff999');
    mkdirSync(older, { recursive: true });
    mkdirSync(newer, { recursive: true });
    mkdirSync(incomplete, { recursive: true });
    writeFileSync(join(older, 'node.exe'), '', 'utf8');
    writeFileSync(join(older, 'index.js'), '', 'utf8');
    writeFileSync(join(newer, 'node.exe'), '', 'utf8');
    writeFileSync(join(newer, 'index.js'), '', 'utf8');
    writeFileSync(join(incomplete, 'index.js'), '', 'utf8');

    const resolved = resolveCursorAgentFromDir(base);
    assert.deepEqual(resolved, {
      cmd: join(newer, 'node.exe'),
      prefixArgs: [join(newer, 'index.js')],
    });

    const extBase = join(base, 'vscode-ext');
    const oldExt = join(extBase, 'openai.chatgpt-26.1000.1-win32-x64', 'bin', 'windows-x86_64');
    const newExt = join(extBase, 'openai.chatgpt-26.1120.50957-win32-x64', 'bin', 'windows-x86_64');
    mkdirSync(oldExt, { recursive: true });
    mkdirSync(newExt, { recursive: true });
    writeFileSync(join(oldExt, 'codex.exe'), '', 'utf8');
    writeFileSync(join(newExt, 'codex.exe'), '', 'utf8');
    assert.equal(resolveCodexFromExtensionsDir(extBase), join(newExt, 'codex.exe'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
