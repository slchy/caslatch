import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, workspaceSnapshot } from './git.mjs';
import { analyzeDiffHints } from './diff-hints.mjs';
import { loadConfig, sanitizeSegment, spawnCrossPlatform } from './run.mjs';

const EMPTY_MARKERS = /^(?:无|none|n\/a|-|—|–)$/i;
const DASH_ONLY_RE = /^(?:-|—|–)+$/;

function stripBullet(line) {
  return line.replace(/^[-*]\s*/, '').trim();
}

/** Resolves the optional architecture contract: explicit option > config > root auto-detect. */
function resolveContractRel(root, cfg, option) {
  if (option === false || option === '') return null;
  const configured = cfg.auditor?.contract;
  const raw = option !== undefined ? option : configured;
  if (raw === false || raw === '') return null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    return normalizeRel(root, raw.trim());
  }
  return existsSync(resolve(root, 'ARCH_CONTRACT.md')) ? 'ARCH_CONTRACT.md' : null;
}

export const DEFAULT_AUDITOR_TOOL = 'codex';
export const DEFAULT_AUDITOR_MODEL = 'gpt-6.2-sol';
export const DEFAULT_REASONING_EFFORT = 'xhigh';
export const DEFAULT_AUDIT_TIMEOUT_MS = 600_000;

const CURSOR_VERSION_DIR_RE = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2})-(\d{2})-(\d{2}))?-[a-f0-9]+$/i;

function cursorVersionSortKey(name) {
  const m = CURSOR_VERSION_DIR_RE.exec(name);
  if (!m) return null;
  const datePart = Number(m[1]) * 10_000 + Number(m[2]) * 100 + Number(m[3]);
  const timePart = m[4] ? Number(m[4]) * 10_000 + Number(m[5]) * 100 + Number(m[6]) : 0;
  return [datePart, timePart, name];
}

/**
 * Resolves `cursor-agent`'s bundled `node.exe` + `index.js` directly from its install
 * directory on Windows (matching `cursor-agent.ps1`'s version selection), bypassing both
 * `cmd.exe` and `powershell.exe` so multi-line prompts with quotes/pipes pass losslessly.
 */
export function resolveCursorAgentFromDir(baseDir) {
  if (!baseDir || !existsSync(baseDir)) return null;
  const directNode = join(baseDir, 'node.exe');
  const directIndex = join(baseDir, 'index.js');
  if (existsSync(directNode) && existsSync(directIndex)) {
    return { cmd: directNode, prefixArgs: [directIndex] };
  }
  const versionsDir = join(baseDir, 'versions');
  if (!existsSync(versionsDir)) return null;
  const candidates = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const key = cursorVersionSortKey(entry.name);
    if (!key) continue;
    const verNode = join(versionsDir, entry.name, 'node.exe');
    const verIndex = join(versionsDir, entry.name, 'index.js');
    if (existsSync(verNode) && existsSync(verIndex)) {
      candidates.push({ key, cmd: verNode, prefixArgs: [verIndex] });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (b.key[0] - a.key[0]) || (b.key[1] - a.key[1]) || b.key[2].localeCompare(a.key[2]));
  return { cmd: candidates[0].cmd, prefixArgs: candidates[0].prefixArgs };
}

/**
 * On Windows, prefers invoking `cursor-agent`'s bundled `node.exe` + `index.js` directly,
 * falling back to the sibling `.ps1` wrapper and finally bare `cursor-agent`.
 */
function resolveCursorAgentCommand() {
  if (process.platform !== 'win32') return { cmd: 'cursor-agent', prefixArgs: [] };
  const where = spawnSync('where.exe', ['cursor-agent'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = where.status === 0 && where.stdout
    ? where.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];

  let fallbackPs1 = null;
  for (const line of lines) {
    const lower = line.toLowerCase();
    const resolved = resolveCursorAgentFromDir(dirname(line));
    if (resolved) return resolved;
    if (lower.endsWith('.ps1') && !fallbackPs1) fallbackPs1 = line;
    if (lower.endsWith('.cmd') && !fallbackPs1) {
      const siblingPs1 = `${line.slice(0, -4)}.ps1`;
      if (existsSync(siblingPs1)) fallbackPs1 = siblingPs1;
    }
  }
  if (process.env.LOCALAPPDATA) {
    const resolved = resolveCursorAgentFromDir(join(process.env.LOCALAPPDATA, 'cursor-agent'));
    if (resolved) return resolved;
  }
  return { cmd: fallbackPs1 ?? 'cursor-agent', prefixArgs: [] };
}

/**
 * Resolves `codex` binary: prefers `PATH`, falling back on Windows to the bundled
 * `codex.exe` inside the latest VS Code ChatGPT extension directory.
 */
export function resolveCodexFromExtensionsDir(extDir) {
  if (!extDir || !existsSync(extDir)) return null;
  const dirs = readdirSync(extDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.toLowerCase().startsWith('openai.chatgpt-'))
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a));
  for (const name of dirs) {
    const candidate = join(extDir, name, 'bin', 'windows-x86_64', 'codex.exe');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveCodexBin() {
  if (process.platform !== 'win32') return 'codex';
  const where = spawnSync('where.exe', ['codex'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (where.status === 0 && where.stdout) {
    const first = where.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first) return first;
  }
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    const extHit = resolveCodexFromExtensionsDir(join(home, '.vscode', 'extensions'));
    if (extHit) return extHit;
  }
  return 'codex';
}

export function buildStaticCodexPayload(root, { basePrompt, specRel, contractRel, changed = [] }) {
  const MAX_BYTES = 480_000;
  const sections = [
    'CRITICAL EXECUTION RULE: All relevant slice spec, architecture contract, git diff, and changed file contents (with exact line numbers) are attached verbatim below. DO NOT call any shell, terminal, file-read, or MCP tool (read-only sandbox shells may stall on Windows). Audit purely from the attached text and end with the exact structured AUDIT / FINDINGS / REDUCE summary.',
    '',
    basePrompt,
  ];
  let budget = MAX_BYTES;
  const appendSection = (header, body) => {
    if (!body || budget <= 0) return;
    const clipped = body.length > budget ? `${body.slice(0, budget)}\n... [truncated]` : body;
    sections.push(`\n===== ${header} =====\n${clipped}`);
    budget -= clipped.length;
  };
  if (specRel) {
    const specAbs = resolve(root, specRel);
    if (existsSync(specAbs)) {
      appendSection(`SPEC: ${specRel}`, readFileSync(specAbs, 'utf8'));
    }
  }
  if (contractRel) {
    const contractAbs = resolve(root, contractRel);
    if (existsSync(contractAbs)) {
      appendSection(`ARCH CONTRACT: ${contractRel}`, readFileSync(contractAbs, 'utf8'));
    }
  }
  const diffRes = spawnSync('git', ['diff', 'HEAD', '--unified=5'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (diffRes.status === 0 && diffRes.stdout?.trim()) {
    appendSection('GIT DIFF HEAD', diffRes.stdout.trim());
  }
  for (const item of Array.isArray(changed) ? changed : []) {
    if (budget <= 0) break;
    const abs = resolve(root, item.path);
    if (!existsSync(abs)) continue;
    try {
      const raw = readFileSync(abs, 'utf8');
      if (raw.includes('\0')) continue;
      const numbered = raw.split(/\r?\n/).map((line, i) => `${i + 1}: ${line}`).join('\n');
      appendSection(`FILE: ${item.path} (${item.status.trim()})`, numbered);
    } catch {
      // skip unreadable/directories
    }
  }
  return sections.join('\n');
}

function normalizeModelId(id) {
  return String(id ?? '').trim().toLowerCase();
}

function formatSummary({
  verdict,
  model,
  authorModel,
  snapshotStatus,
  findings,
  reduce,
  auditIncomplete,
  observations,
  reportRel,
}) {
  const reduceText = auditIncomplete ? 'MISSING (AUDIT_INCOMPLETE)' : (reduce ?? 'N/A');
  const lines = [
    `AUDIT: ${verdict}`,
    `MODEL: ${model} (author: ${authorModel})`,
    `SNAPSHOT: ${snapshotStatus}`,
    `FINDINGS: ${findings.length === 0 ? '无' : findings.join(' ; ')}`,
    `REDUCE: ${reduceText}`,
  ];
  if (observations.length > 0) {
    lines.push(`OBSERVATIONS: ${observations.join(' ; ')}`);
  }
  lines.push(`REPORT: ${reportRel}`);
  return lines.join('\n');
}

export function parseAuditorOutput(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/).map((line) => line.trim());
  let verdict = null;
  let reduce = null;
  let section = null;
  const findings = [];
  const observations = [];

  for (const line of lines) {
    if (!line) continue;

    const verdictMatch = /^AUDIT:\s*(PASS|BLOCK)\b/i.exec(line);
    if (verdictMatch) {
      verdict = verdictMatch[1].toUpperCase();
      section = null;
      continue;
    }
    const findingsHeader = /^(?:FINDINGS|ISSUES):\s*(.*)$/i.exec(line);
    if (findingsHeader) {
      section = 'findings';
      const rest = stripBullet(findingsHeader[1]);
      if (rest && !EMPTY_MARKERS.test(rest)) findings.push(rest);
      continue;
    }
    const reduceHeader = /^REDUCE:\s*(.*)$/i.exec(line);
    if (reduceHeader) {
      section = 'reduce';
      reduce = null;
      const rest = stripBullet(reduceHeader[1]);
      if (rest && !DASH_ONLY_RE.test(rest)) reduce = rest;
      continue;
    }
    const observationsHeader = /^OBSERVATIONS:\s*(.*)$/i.exec(line);
    if (observationsHeader) {
      section = 'observations';
      const rest = stripBullet(observationsHeader[1]);
      if (rest && !EMPTY_MARKERS.test(rest)) observations.push(rest);
      continue;
    }
    if (/^(?:MODEL|SNAPSHOT|REPORT):/i.test(line)) {
      section = null;
      continue;
    }

    if (section === 'findings') {
      if (/^[-*]/.test(line)) {
        const item = stripBullet(line);
        if (item && !EMPTY_MARKERS.test(item)) findings.push(item);
      } else if (/^\[(?:HIGH|MED|LOW|CRITICAL)\]/i.test(line)) {
        findings.push(line);
      }
    } else if (section === 'observations') {
      if (/^[-*]\s+/.test(line)) {
        const item = stripBullet(line);
        if (item && !EMPTY_MARKERS.test(item)) observations.push(item);
      }
    } else if (section === 'reduce') {
      if (/^[-*]\s+/.test(line)) {
        const item = stripBullet(line);
        if (item && !DASH_ONLY_RE.test(item)) reduce = reduce ? `${reduce} ; ${item}` : item;
      } else if (reduce === null && !DASH_ONLY_RE.test(line)) {
        reduce = line;
      }
    }
  }

  return { verdict, findings, issues: findings, reduce, observations };
}

export function buildAuditPrompt({
  stage,
  specRel,
  contractRel,
  customPrompt,
  changed = [],
  diffHintsText = '',
} = {}) {
  const parts = [
    'You are an independent, strictly READ-ONLY heterogeneous code & test auditor.',
    'HARD RULE: DO NOT edit, create, delete, format, stage, or commit any file. Zero workspace writes are allowed; read-only source inspection only.',
    'AUDIT IRON LAWS:',
    '1. Every DIFF_HINTS item is a navigation pointer only. Verify it against the original source before judging it; reporting a hint directly as a finding invalidates the audit.',
    '2. Judge only lines touched by this diff. Pre-existing background issues belong in OBSERVATIONS, never in FINDINGS.',
    '3. No HIGH finding without a concrete trigger: an executable input/call path, or (for concurrency/persistence/state-machine defects in static audit) an explicit interleaving sequence or crash-point trace referencing exact lines in the diff; pure speculation without a trigger sequence must be downgraded or placed in OBSERVATIONS.',
    `Stage: ${stage ?? 'adhoc'}`,
  ];
  if (specRel) {
    parts.push(`Slice spec file: ${specRel}`);
  }
  if (contractRel) {
    parts.push(`ARCH CONTRACT (read-only reference): ${contractRel}`);
  }
  if (Array.isArray(changed) && changed.length > 0) {
    parts.push(`Changed files (${changed.length}): ${changed.map((c) => `${c.status.trim()}:${c.path}`).join(', ')}`);
  }
  parts.push(
    customPrompt
      ? `Focus:\n${customPrompt}`
      : [
        'Focus (default behavioral checks):',
        '- Masking: a defensive fallback or broad catch that hides a real failure.',
        '- Zero-semantics forwarding wrapper: an extra layer that only forwards without adding behavior.',
        '- Reinventing an existing repo capability instead of reusing it.',
        '- Out-of-scope changes or formatting noise unrelated to the slice.',
        'Also inspect concurrency/race seams, security and auth boundaries, core state machines, and persistence atomicity.',
      ].join('\n'),
  );
  parts.push(
    'MANDATORY REDUCTION PASS: state the removable layer, compatibility branch, or redundant abstraction this diff should delete (write 无 when none). A response missing a non-empty REDUCE: field fails the audit as AUDIT_INCOMPLETE.',
    'End with this exact structured summary:',
    'AUDIT: PASS | BLOCK',
    'FINDINGS:',
    '- [HIGH|MED|LOW] file:line — one-sentence issue (or 无)',
    'REDUCE: <removable layer/compat branch, or 无>',
    'OBSERVATIONS: (optional; omit when empty)',
  );
  if (diffHintsText) {
    parts.push(`DIFF_HINTS (navigation only, not a verdict or finding list — verify every item against source):\n${diffHintsText}`);
  }
  return parts.join('\n\n');
}

function writeReport(reportAbs, headerLines, body) {
  mkdirSync(dirname(reportAbs), { recursive: true });
  writeFileSync(reportAbs, [...headerLines, '', '---', '', body || '(empty output)', ''].join('\n'), 'utf8');
}

/**
 * One-shot read-only heterogeneous audit:
 * - Enforces model-id mutex (`model !== authorModel`), isolated report logging, and
 *   before/after workspace snapshot verification.
 * - Returns `AUDIT: PASS | BLOCK | UNAVAILABLE`. If `UNAVAILABLE`, the coordinator decides
 *   whether to review directly, dispatch read-only `dsh`, or pick another auditor.
 */
export function runHeterogeneousAudit(root, options = {}) {
  const cfg = loadConfig(root) ?? {};
  const stage = sanitizeSegment(options.stage ?? 'adhoc');
  const authorModel = String(options.authorModel ?? cfg.defaults?.authorModel ?? '').trim();
  const hasExplicitModel = options.model !== undefined && options.model !== null;
  const hasConfigModel = cfg.auditor && Object.prototype.hasOwnProperty.call(cfg.auditor, 'model');
  const auditorModel = String(
    hasExplicitModel ? options.model : (hasConfigModel ? cfg.auditor.model : DEFAULT_AUDITOR_MODEL),
  ).trim();
  const auditorTool = String(options.auditor ?? cfg.auditor?.tool ?? DEFAULT_AUDITOR_TOOL).trim();
  const hasExplicitReasoning = options.reasoningEffort !== undefined && options.reasoningEffort !== null;
  const hasConfigReasoning = cfg.auditor && Object.prototype.hasOwnProperty.call(cfg.auditor, 'reasoningEffort');
  const reasoningEffort = String(
    hasExplicitReasoning
      ? options.reasoningEffort
      : (hasConfigReasoning ? cfg.auditor.reasoningEffort : (auditorTool === 'codex' ? DEFAULT_REASONING_EFFORT : '')),
  ).trim();
  const customCmd = options.cmd ?? cfg.auditor?.cmd ?? null;
  const customCmdArgs = Array.isArray(options.cmdArgs) && options.cmdArgs.length > 0
    ? options.cmdArgs
    : (cfg.auditor?.args ?? []);
  const rawTimeout = Number(options.timeoutMs ?? cfg.auditor?.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_AUDIT_TIMEOUT_MS;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportRel = `.dsh/logs/audit-${stage}-${sanitizeSegment(auditorModel || 'none')}-${stamp}-${randomBytes(3).toString('hex')}.md`;
  const reportAbs = resolve(root, reportRel);

  const finish = ({
    verdict,
    snapshotClean = true,
    findings = [],
    reduce = null,
    auditIncomplete = false,
    observations = [],
    headers = [],
    body = '',
  }) => {
    const snapshotStatus = snapshotClean ? 'CLEAN' : 'DIRTY';
    writeReport(reportAbs, headers, body);
    const text = formatSummary({
      verdict,
      model: auditorModel || '(none)',
      authorModel: authorModel || '(missing)',
      snapshotStatus,
      findings,
      reduce,
      auditIncomplete,
      observations,
      reportRel,
    });
    return {
      ok: verdict === 'PASS' && snapshotClean,
      verdict,
      snapshotClean,
      auditIncomplete,
      reduce,
      observations,
      reportRel,
      text,
    };
  };

  // Unconfigured heterogeneous auditor -> UNAVAILABLE (let coordinator decide).
  if (!customCmd && (auditorTool.toLowerCase() === 'none' || !auditorModel)) {
    const msg = 'No heterogeneous auditor configured.';
    return finish({
      verdict: 'UNAVAILABLE',
      findings: [msg],
      headers: [`# Audit Unavailable (${stage})`, `Author: ${authorModel || '(missing)'}`, `Auditor: (none)`],
      body: msg,
    });
  }

  // Iron Law #1: strict model-id mutual exclusion (fail-closed, zero quota spent).
  if (!authorModel) {
    const msg = '[High] --author-model (or defaults.authorModel) is required for model-id mutex check.';
    return finish({
      verdict: 'BLOCK',
      findings: [msg],
      headers: [`# Audit Blocked (${stage})`, 'Author: (missing)', `Auditor: ${auditorModel}`],
      body: msg,
    });
  }
  if (normalizeModelId(authorModel) === normalizeModelId(auditorModel)) {
    const msg = `[High] Model-id mutex violated: auditor "${auditorModel}" === author "${authorModel}".`;
    return finish({
      verdict: 'BLOCK',
      findings: [msg],
      headers: [`# Audit Blocked (${stage})`, `Author: ${authorModel}`, `Auditor: ${auditorModel}`],
      body: msg,
    });
  }

  const specRel = options.spec ? normalizeRel(root, options.spec) : null;
  let customPrompt = options.prompt ?? '';
  if (!customPrompt && options.promptFile) {
    const promptAbs = resolve(root, options.promptFile);
    if (!existsSync(promptAbs)) {
      throw new Error(`Prompt file not found: ${options.promptFile}`);
    }
    customPrompt = readFileSync(promptAbs, 'utf8').trim();
  }

  const contractRel = resolveContractRel(root, cfg, options.contract);
  const diffHintsText = options.diffHints === false ? '' : analyzeDiffHints(root).formatted;
  const changed = listChangedFiles(root);
  const fullPrompt = buildAuditPrompt({
    stage,
    specRel,
    contractRel,
    customPrompt,
    changed,
    diffHintsText,
  });

  let cmd;
  let args;
  let spawnEnv = process.env;
  let spawnCwd = root;
  let spawnInput = undefined;
  let codexOutAbs = null;
  if (customCmd) {
    cmd = customCmd;
    args = customCmdArgs.map((arg) =>
      String(arg)
        .replaceAll('{{model}}', auditorModel)
        .replaceAll('{{workspace}}', root)
        .replaceAll('{{prompt}}', fullPrompt)
        .replaceAll('{{stage}}', stage),
    );
  } else if (auditorTool === 'cursor-agent') {
    const resolved = resolveCursorAgentCommand();
    cmd = resolved.cmd;
    args = [
      ...resolved.prefixArgs,
      '--mode', 'ask', '--print', '--trust', '--model', auditorModel, '--workspace', root, fullPrompt,
    ];
    spawnEnv = {
      ...process.env,
      CURSOR_INVOKED_AS: process.env.CURSOR_INVOKED_AS || 'cursor-agent',
      ...(!process.env.NODE_COMPILE_CACHE && process.env.LOCALAPPDATA
        ? { NODE_COMPILE_CACHE: join(process.env.LOCALAPPDATA, 'cursor-compile-cache') }
        : {}),
    };
  } else if (auditorTool === 'codex') {
    cmd = resolveCodexBin();
    codexOutAbs = join(tmpdir(), `caslatch-codex-${Date.now()}-${randomBytes(4).toString('hex')}.md`);
    spawnCwd = tmpdir();
    spawnInput = buildStaticCodexPayload(root, { basePrompt: fullPrompt, specRel, contractRel, changed });
    args = [
      'exec',
      '--sandbox', 'read-only',
      '--ephemeral',
      '--skip-git-repo-check',
      '--color', 'never',
      '-m', auditorModel,
      ...(reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`] : []),
      '-C', tmpdir(),
      '-o', codexOutAbs,
      '-',
    ];
  } else {
    throw new Error(`Unsupported auditor tool "${auditorTool}". Use "cursor-agent", "codex", "none", or pass --cmd.`);
  }

  // Iron Law #3: compare full workspace snapshot BEFORE and AFTER auditor execution.
  const beforeSnap = workspaceSnapshot(root);
  const startedAt = Date.now();
  const res = spawnCrossPlatform(cmd, args, {
    cwd: spawnCwd,
    env: spawnEnv,
    encoding: 'utf8',
    stdio: [spawnInput !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    ...(spawnInput !== undefined ? { input: spawnInput } : {}),
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;
  const afterSnap = workspaceSnapshot(root);
  const snapshotClean = beforeSnap === afterSnap;

  let codexLastMessage = '';
  if (codexOutAbs && existsSync(codexOutAbs)) {
    try {
      codexLastMessage = readFileSync(codexOutAbs, 'utf8').trim();
    } finally {
      rmSync(codexOutAbs, { force: true });
    }
  }

  const rawOutput = [
    codexLastMessage,
    codexLastMessage ? '' : (res.stdout ?? ''),
    codexLastMessage ? '' : (res.stderr ?? ''),
    res.error ? `SPAWN_ERROR: ${res.error.message}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .trim();
  const exitCode = res.error ? 1 : (res.status ?? 1);
  const parsed = parseAuditorOutput(rawOutput);
  const findings = [...parsed.findings];

  let verdict;
  let auditIncomplete = false;
  if (!snapshotClean) {
    verdict = 'BLOCK';
    findings.unshift('[High] Read-only invariant violated: workspace snapshot changed during audit.');
  } else if (res.error || (exitCode !== 0 && parsed.verdict === null)) {
    verdict = 'UNAVAILABLE';
    const firstLine = rawOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? `exit=${exitCode}`;
    findings.unshift(`Auditor unavailable (exit=${exitCode}): ${firstLine.slice(0, 140)}`);
  } else if (parsed.verdict === null) {
    verdict = 'BLOCK';
    findings.unshift('[High] Auditor output omitted structured "AUDIT: PASS | BLOCK" verdict (fail-closed).');
  } else if (parsed.reduce === null) {
    verdict = 'BLOCK';
    auditIncomplete = true;
    findings.unshift('[High] AUDIT_INCOMPLETE: missing required REDUCE: field');
  } else {
    verdict = parsed.verdict;
  }

  return finish({
    verdict,
    snapshotClean,
    findings,
    reduce: parsed.reduce,
    auditIncomplete,
    observations: parsed.observations,
    headers: [
      '# Heterogeneous Audit Report',
      `- Stage: ${stage}`,
      `- Auditor: ${auditorModel} (${customCmd ?? auditorTool})`,
      `- Author: ${authorModel}`,
      `- Snapshot: ${snapshotClean ? 'CLEAN' : 'DIRTY'} (before=${beforeSnap.slice(0, 12)}, after=${afterSnap.slice(0, 12)})`,
      `- Exit: ${exitCode} (${durationMs}ms)`,
      `- Verdict: ${verdict}`,
    ],
    body: rawOutput,
  });
}
