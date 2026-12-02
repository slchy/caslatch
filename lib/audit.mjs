import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, workspaceSnapshot } from './git.mjs';
import { loadConfig, sanitizeSegment, spawnCrossPlatform } from './run.mjs';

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

function buildStaticCodexPayload(root, { basePrompt, specRel, changed }) {
  const MAX_BYTES = 480_000;
  const sections = [
    'CRITICAL EXECUTION RULE: All relevant slice spec, git diff, and changed file contents (with exact line numbers) are attached verbatim below. DO NOT call any shell, terminal, file-read, or MCP tool (read-only sandbox shells may stall on Windows). Audit purely from the attached text and end with the exact structured AUDIT / ISSUES summary.',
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
  const diffRes = spawnSync('git', ['diff', 'HEAD', '--unified=5'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (diffRes.status === 0 && diffRes.stdout?.trim()) {
    appendSection('GIT DIFF HEAD', diffRes.stdout.trim());
  }
  for (const item of changed) {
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

function formatSummary({ verdict, model, authorModel, snapshotStatus, issues, reportRel }) {
  const issueText = issues.length === 0 ? '无' : issues.join(' ; ');
  return [
    `AUDIT: ${verdict}`,
    `MODEL: ${model} (author: ${authorModel})`,
    `SNAPSHOT: ${snapshotStatus}`,
    `ISSUES: ${issueText}`,
    `REPORT: ${reportRel}`,
  ].join('\n');
}

function parseAuditorOutput(rawText) {
  const lines = rawText.split(/\r?\n/).map((line) => line.trim());
  let verdict = null;
  const issues = [];
  let inIssuesBlock = false;

  for (const line of lines) {
    const verdictMatch = /^AUDIT:\s*(PASS|BLOCK)\b/i.exec(line);
    if (verdictMatch) {
      verdict = verdictMatch[1].toUpperCase();
      inIssuesBlock = false;
      continue;
    }
    const issuesInline = /^ISSUES:\s*(.*)$/i.exec(line);
    if (issuesInline) {
      inIssuesBlock = true;
      const rest = issuesInline[1].trim();
      if (rest && !/^(none|无|n\/a|-)$/i.test(rest)) {
        issues.push(rest);
      }
      continue;
    }
    if (/^(MODEL|SNAPSHOT|REPORT):/i.test(line)) {
      inIssuesBlock = false;
      continue;
    }
    if (inIssuesBlock && /^[-*]?\s*\[(High|Med|Critical|Low)\]/i.test(line)) {
      issues.push(line.replace(/^[-*]\s*/, ''));
    }
  }

  return { verdict, issues };
}

function buildAuditPrompt({ stage, specRel, customPrompt, changed }) {
  const parts = [
    'You are an independent, strictly READ-ONLY heterogeneous code & test auditor.',
    'HARD RULES:',
    '1. DO NOT edit, create, delete, format, or stage any file. Zero workspace writes allowed.',
    '2. Audit independently based on the spec, tests, and implementation diff.',
    `Stage: ${stage}`,
  ];
  if (specRel) {
    parts.push(`Slice spec file: ${specRel}`);
  }
  if (changed.length > 0) {
    parts.push(`Changed files (${changed.length}): ${changed.map((c) => `${c.status.trim()}:${c.path}`).join(', ')}`);
  }
  parts.push(
    customPrompt
      ? `Focus:\n${customPrompt}`
      : 'Focus: Check (a) whether tests accurately cover the spec without being overly loose or over-mocked, and (b) concurrency races, auth/security boundaries, core state machines, persistence atomicity, and cross-module / multi-entry wiring.',
  );
  parts.push(
    'End your response with this exact structured summary (one line per issue):',
    'AUDIT: PASS | BLOCK',
    'ISSUES:',
    '- [High|Med] file:line one-sentence issue (or "无" if PASS)',
  );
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
  const cfg = loadConfig(root);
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

  const finish = ({ verdict, snapshotClean = true, issues = [], headers = [], body = '' }) => {
    const snapshotStatus = snapshotClean ? 'CLEAN' : 'DIRTY';
    writeReport(reportAbs, headers, body);
    const text = formatSummary({
      verdict,
      model: auditorModel || '(none)',
      authorModel: authorModel || '(missing)',
      snapshotStatus,
      issues,
      reportRel,
    });
    return { ok: verdict === 'PASS' && snapshotClean, verdict, snapshotClean, reportRel, text };
  };

  // Unconfigured heterogeneous auditor -> UNAVAILABLE (let coordinator decide).
  if (!customCmd && (auditorTool.toLowerCase() === 'none' || !auditorModel)) {
    const msg = 'No heterogeneous auditor configured.';
    return finish({
      verdict: 'UNAVAILABLE',
      issues: [msg],
      headers: [`# Audit Unavailable (${stage})`, `Author: ${authorModel || '(missing)'}`, `Auditor: (none)`],
      body: msg,
    });
  }

  // Iron Law #1: strict model-id mutual exclusion (fail-closed, zero quota spent).
  if (!authorModel) {
    const msg = '[High] --author-model (or defaults.authorModel) is required for model-id mutex check.';
    return finish({
      verdict: 'BLOCK',
      issues: [msg],
      headers: [`# Audit Blocked (${stage})`, 'Author: (missing)', `Auditor: ${auditorModel}`],
      body: msg,
    });
  }
  if (normalizeModelId(authorModel) === normalizeModelId(auditorModel)) {
    const msg = `[High] Model-id mutex violated: auditor "${auditorModel}" === author "${authorModel}".`;
    return finish({
      verdict: 'BLOCK',
      issues: [msg],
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

  const changed = listChangedFiles(root);
  const fullPrompt = buildAuditPrompt({ stage, specRel, customPrompt, changed });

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
    spawnInput = buildStaticCodexPayload(root, { basePrompt: fullPrompt, specRel, changed });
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
  const issues = [...parsed.issues];

  let verdict;
  if (!snapshotClean) {
    verdict = 'BLOCK';
    issues.unshift('[High] Read-only invariant violated: workspace snapshot changed during audit.');
  } else if (res.error || (exitCode !== 0 && parsed.verdict === null)) {
    verdict = 'UNAVAILABLE';
    const firstLine = rawOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? `exit=${exitCode}`;
    issues.unshift(`Auditor unavailable (exit=${exitCode}): ${firstLine.slice(0, 140)}`);
  } else if (parsed.verdict === null) {
    verdict = 'BLOCK';
    issues.unshift('[High] Auditor output omitted structured "AUDIT: PASS | BLOCK" verdict (fail-closed).');
  } else {
    verdict = parsed.verdict;
  }

  return finish({
    verdict,
    snapshotClean,
    issues,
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
