import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, workspaceSnapshot } from './git.mjs';
import { loadConfig, sanitizeSegment, spawnCrossPlatform } from './run.mjs';

export const DEFAULT_AUDITOR_TOOL = 'cursor-agent';
export const DEFAULT_AUDITOR_MODEL = 'grok-4.7-xhigh-fast';

/**
 * On Windows, `cursor-agent.cmd` is a thin `%*` wrapper around `cursor-agent.ps1`.
 * Resolving directly to the sibling `.ps1` avoids `cmd.exe` mangling pipes/quotes/newlines
 * in multi-line audit prompts (`AUDIT: PASS | BLOCK`).
 */
function resolveCursorAgentBin() {
  if (process.platform !== 'win32') return 'cursor-agent';
  const where = spawnSync('where.exe', ['cursor-agent'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (where.status === 0 && where.stdout) {
    for (const line of where.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (line.toLowerCase().endsWith('.ps1')) return line;
      if (line.toLowerCase().endsWith('.cmd')) {
        const siblingPs1 = `${line.slice(0, -4)}.ps1`;
        if (existsSync(siblingPs1)) return siblingPs1;
      }
    }
  }
  return 'cursor-agent';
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
  const customCmd = options.cmd ?? cfg.auditor?.cmd ?? null;
  const customCmdArgs = Array.isArray(options.cmdArgs) && options.cmdArgs.length > 0
    ? options.cmdArgs
    : (cfg.auditor?.args ?? []);
  const rawTimeout = Number(options.timeoutMs ?? cfg.auditor?.timeoutMs ?? 300_000);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 300_000;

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

  const fullPrompt = buildAuditPrompt({ stage, specRel, customPrompt, changed: listChangedFiles(root) });

  let cmd;
  let args;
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
    cmd = resolveCursorAgentBin();
    args = ['--mode', 'ask', '--print', '--trust', '--model', auditorModel, '--workspace', root, fullPrompt];
  } else {
    throw new Error(`Unsupported auditor tool "${auditorTool}". Use "cursor-agent", "none", or pass --cmd.`);
  }

  // Iron Law #3: compare full workspace snapshot BEFORE and AFTER auditor execution.
  const beforeSnap = workspaceSnapshot(root);
  const startedAt = Date.now();
  const res = spawnCrossPlatform(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;
  const afterSnap = workspaceSnapshot(root);
  const snapshotClean = beforeSnap === afterSnap;

  const rawOutput = [res.stdout ?? '', res.stderr ?? '', res.error ? `SPAWN_ERROR: ${res.error.message}` : '']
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
