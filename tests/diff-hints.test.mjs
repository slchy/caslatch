import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeDiffHints } from '../lib/diff-hints.mjs';

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'caslatch-diff-hints-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@caslatch.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Caslatch Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, '.gitignore'), '.dsh/\nagents/.upstream/\n', 'utf8');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/base.js'), 'export const base = 1;\nconst removed = value as any;\nconst unchanged = value as any;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function writeText(root, rel, content) {
  const path = join(root, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function rulesFor(result, file) {
  return result.hints.filter((hint) => hint.file === file).map((hint) => hint.rule);
}

test('scans added diff lines and untracked text while excluding deleted, unchanged, internal, binary, and default non-code content', () => {
  const repo = makeTempRepo();
  try {
    writeText(repo, 'src/base.js', [
      'export const base = 2;',
      'const unchanged = value as any;',
      '',
    ].join('\n'));
    writeText(repo, 'src/new.js', 'const added = value as any;\n');
    writeText(repo, 'src/note.md', 'const ignored = value as any;\n');
    writeText(repo, 'src/config.json', '{"value":"as any"}\n');
    writeText(repo, '.dsh/generated.js', 'const internal = value as any;\n');
    writeText(repo, 'agents/.upstream/generated.js', 'const upstream = value as any;\n');
    writeText(repo, 'src/binary.js', 'const binary = value as any;\n');
    writeFileSync(join(repo, 'src/binary.js'), Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x00, 0x61, 0x73, 0x20, 0x61, 0x6e, 0x79]));
    execFileSync('git', ['add', '-f', '.dsh/generated.js', 'agents/.upstream/generated.js'], { cwd: repo, stdio: 'ignore' });

    const result = analyzeDiffHints(repo);

    assert.deepEqual(rulesFor(result, 'src/base.js'), []);
    assert.deepEqual(rulesFor(result, 'src/new.js'), ['ESCAPE']);
    assert.deepEqual(rulesFor(result, 'src/note.md'), []);
    assert.deepEqual(rulesFor(result, 'src/config.json'), []);
    assert.deepEqual(rulesFor(result, '.dsh/generated.js'), []);
    assert.deepEqual(rulesFor(result, 'agents/.upstream/generated.js'), []);
    assert.deepEqual(rulesFor(result, 'src/binary.js'), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('recognizes single-line and contiguous multi-line empty catches but ignores non-empty bodies', () => {
  const repo = makeTempRepo();
  try {
    writeText(repo, 'src/catches.js', [
      'try { run(); } catch {}',
      'try { run(); } catch (e) { /* ignored */ }',
      'try { run(); } catch (err) {',
      '  // ignore',
      '}',
      'try { run(); } catch (err) { recover(err); }',
      '',
    ].join('\n'));
    writeText(repo, 'src/catches.py', [
      'try:',
      '    run()',
      'except ValueError: pass',
      'try:',
      '    run()',
      'except OSError:',
      '    pass',
      'try:',
      '    run()',
      'except RuntimeError:',
      '    recover()',
      '',
    ].join('\n'));

    const result = analyzeDiffHints(repo);

    assert.equal(rulesFor(result, 'src/catches.js').filter((rule) => rule === 'EMPTY_CATCH').length, 3);
    assert.equal(rulesFor(result, 'src/catches.py').filter((rule) => rule === 'EMPTY_CATCH').length, 2);
    assert.ok(!result.hints.some((hint) => hint.file === 'src/catches.js' && hint.excerpt.includes('recover')));
    assert.ok(!result.hints.some((hint) => hint.file === 'src/catches.py' && hint.excerpt.includes('recover')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('emits one SPIKE hint at the first fallback only at the per-file threshold and formats navigation hotspots', () => {
  const repo = makeTempRepo();
  try {
    writeText(repo, 'src/four.js', Array.from({ length: 4 }, (_, i) => `const v${i} = value ?? '';`).join('\n') + '\n');
    writeText(repo, 'src/five.js', Array.from({ length: 5 }, (_, i) => `const v${i} = value ?? '';`).join('\n') + '\n');
    const below = analyzeDiffHints(repo);
    assert.deepEqual(rulesFor(below, 'src/four.js'), []);
    assert.equal(rulesFor(below, 'src/five.js').filter((rule) => rule === 'SPIKE').length, 1);
    const spike = below.hints.find((hint) => hint.file === 'src/five.js' && hint.rule === 'SPIKE');
    assert.equal(spike.line, 1);
    assert.ok(below.mustInspect.includes('src/five.js'));
    assert.match(below.formatted, /DIFF_HINTS/i);
    assert.match(below.formatted, /navigation/i);
    assert.match(below.formatted, /verify against source/i);
    assert.match(below.formatted, /src\/five\.js:1 \[SPIKE\]/);
    assert.match(below.formatted, /HOTSPOTS:/);

    writeText(repo, 'src/five.js', Array.from({ length: 5 }, (_, i) => `const v${i} = value ?? '';`).join('\n') + '\n');
    const disabled = analyzeDiffHints(repo, { enabled: false });
    assert.deepEqual(disabled, { hints: [], fileScores: [], mustInspect: [], formatted: '' });

    const noHintsRepo = makeTempRepo();
    try {
      writeText(noHintsRepo, 'src/ordinary.js', 'export const ordinary = 2;\n');
      assert.equal(analyzeDiffHints(noHintsRepo).formatted, '');
    } finally {
      rmSync(noHintsRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('detects whitespace-only formatting hunks and leaves semantic changes unclassified', () => {
  const repo = makeTempRepo();
  try {
    writeText(repo, 'src/base.js', 'export   const base = 1;\nconst removed = value as any;\nconst unchanged = value as any;\n');
    writeText(repo, 'src/semantic.js', 'const value = 2;\n');

    const result = analyzeDiffHints(repo);

    assert.equal(rulesFor(result, 'src/base.js').filter((rule) => rule === 'FORMAT_NOISE').length, 1);
    assert.deepEqual(rulesFor(result, 'src/semantic.js'), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('finds increasing control-flow nesting once per block and consecutive boolean arguments', () => {
  const repo = makeTempRepo();
  try {
    writeText(repo, 'src/nested.js', [
      'if (first) {',
      '  for (const item of items) {',
      '    while (ready) {',
      '      if (matches(item)) {',
      '        run(item);',
      '      }',
      '    }',
      '  }',
      '}',
      'const object = {',
      '  first: {',
      '    second: { value: 1 },',
      '  },',
      '};',
      'if (guardA) {',
      '  if (guardB) {',
      '    if (guardC) run();',
      '  }',
      '}',
      'if (ready) return;',
      'auditOutcome("x", 0, false, false);',
      'singleFlag("x", false);',
      'for (const flag of [true, false]) {',
      '  run(flag);',
      '}',
      '',
    ].join('\n'));

    const result = analyzeDiffHints(repo);
    const nestedHints = result.hints.filter((hint) => hint.file === 'src/nested.js' && hint.rule === 'DEEP_NESTING');

    assert.equal(nestedHints.length, 1);
    assert.equal(nestedHints[0].line, 4);
    assert.equal(rulesFor(result, 'src/nested.js').filter((rule) => rule === 'BOOL_ARGS').length, 1);

    // Control-flow stack must pop across closed functions/blocks so separate shallow blocks do not falsely stack.
    writeText(repo, 'src/separate-fns.js', [
      'function fn1() {',
      '  if (a) {',
      '    return 1;',
      '  }',
      '}',
      'function fn2(items) {',
      '  return items.map((x) => {',
      '    if (x.a) {',
      '      if (x.b) {',
      '        if (x.c) {',
      '          return 2;',
      '        }',
      '      }',
      '    }',
      '    return 0;',
      '  });',
      '}',
      '',
    ].join('\n'));
    const sepResult = analyzeDiffHints(repo);
    assert.deepEqual(rulesFor(sepResult, 'src/separate-fns.js'), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('scores files, ranks must-inspect deterministically, and honors config and option overrides', () => {
  const repo = makeTempRepo();
  try {
    writeText(repo, 'src/z-high.js', 'const a = value as any;\nconst b = other as any;\n');
    writeText(repo, 'src/a-spike.js', Array.from({ length: 5 }, (_, i) => `const a${i} = value ?? '';`).join('\n') + '\n');
    writeText(repo, 'src/b-spike.js', Array.from({ length: 5 }, (_, i) => `const b${i} = value ?? '';`).join('\n') + '\n');
    writeText(repo, 'src/low.js', 'const low = value as any;\n');

    const result = analyzeDiffHints(repo);
    assert.deepEqual(result.mustInspect, ['src/z-high.js', 'src/a-spike.js']);
    assert.deepEqual(result.fileScores.slice(0, 3).map(({ file, score }) => [file, score]), [
      ['src/z-high.js', 4],
      ['src/a-spike.js', 3],
      ['src/b-spike.js', 3],
    ]);
    assert.ok(result.hints.some((hint) => hint.file === 'src/low.js'));
    assert.ok(result.fileScores.some((item) => item.file === 'src/low.js' && item.score === 2));
    assert.ok(!result.mustInspect.includes('src/low.js'));
    assert.deepEqual(analyzeDiffHints(repo, { maxMustInspect: 1 }).mustInspect, ['src/z-high.js']);

    writeText(repo, 'agents/caslatch.json', JSON.stringify({
      diffHints: {
        enabled: true,
        minScore: 3,
        maxMustInspect: 1,
        disableRules: ['ESCAPE'],
        weights: { SPIKE: 2 },
        patterns: [{ name: 'CUSTOM_MARKER', pattern: 'specialMarker', weight: 3 }],
      },
    }) + '\n');
    writeText(repo, 'src/custom.js', 'const value = specialMarker;\nconst hidden = value as any;\n');
    const configured = analyzeDiffHints(repo);
    assert.deepEqual(rulesFor(configured, 'src/custom.js'), ['CUSTOM_MARKER']);
    assert.ok(configured.mustInspect.includes('src/custom.js'));
    assert.equal(configured.mustInspect.length, 1);

    writeText(repo, 'agents/caslatch.json', JSON.stringify({ diffHints: { enabled: false } }) + '\n');
    assert.deepEqual(analyzeDiffHints(repo), { hints: [], fileScores: [], mustInspect: [], formatted: '' });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
