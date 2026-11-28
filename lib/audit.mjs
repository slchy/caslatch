import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, workspaceSnapshot } from './git.mjs';
import { loadConfig, sanitizeSegment, spawnCrossPlatform } from './run.mjs';

export const DEFAULT_AUDITOR_TOOL = 'cursor-agent';
export const DEFAULT_AUDITOR_MODEL = 'grok-4.7-xhigh-fast';
export const DEFAULT_FALLBACK_DSH_CMD = 'dsh';
export const DEFAULT_FALLBACK_DSH_ARGS = ['--profile', 'headless', '-'];

const VALID_FALLBACKS = new Set(['none', 'dsh', 'coordinator']);
const UNAVAILABLE_RE = /quota|credit|rate.?limit|too many requests|\b429\b|\b401\b|\b403\b|unauthori|auth|login|sign.?in|not recognized|not found|enoent|econn|etimedout|network|timeout|unavailable|offline|overloaded|capacity|billing|subscription|exhausted|spawn_error/i;

function normalizeModelId(id) {
  return String(id ?? '').trim().toLowerCase();
}

function normalizeFallback(raw, defaultValue = 'none') {
  const val = String(raw ?? defaultValue).trim().toLowerCase();
  if (!VALID_FALLBACKS.has(val)) {
    throw new Error(`Invalid fallback "${raw}": expected "none", "dsh", or "coordinator".`);
  }
  return val;
}

function formatAuditSummary({ verdict, mode, model, authorModel, snapshotStatus, issues, reportRel }) {
  const issueText = issues.length === 0 ? '无' : issues.join(' ; ');
  const lines = [`AUDIT: ${verdict}`];
  if (mode) {
    lines.push(`MODE: ${mode}`);
  }
  lines.push(
    `MODEL: ${model} (author: ${authorModel})`,
    `SNAPSHOT: ${snapshotStatus}`,
    `ISSUES: ${issueText}`,
    `REPORT: ${reportRel}`,
  );
  return lines.join('\n');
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
    if (/^(MODEL|MODE|SNAPSHOT|REPORT):/i.test(line)) {
      inIssuesBlock = false;
      continue;
    }
    if (inIssuesBlock && /^[-*]?\s*\[(High|Med|Critical|Low|Info)\]/i.test(line)) {
      issues.push(line.replace(/^[-*]\s*/, ''));
    }
  }

  return { verdict, issues };
}

function buildAuditPrompt({ stage, specRel, customPrompt, changed }) {
  const parts = [
    'You are an independent, strictly READ-ONLY code & test auditor.',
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
  if (customPrompt) {
    parts.push(`Focus:\n${customPrompt}`);
  } else {
    parts.push(
      'Focus: Check (a) whether tests accurately cover the spec without being overly loose or over-mocked, and (b) concurrency races, auth/security boundaries, core state machines, persistence atomicity, and cross-module / multi-entry wiring.',
    );
  }

  parts.push(
    'End your response with this exact structured summary (one line per issue):',
    'AUDIT: PASS | BLOCK',
    'ISSUES:',
    '- [High|Med] file:line one-sentence issue (or "无" if PASS)',
  );

  return parts.join('\n\n');
}

function isUnavailableFailure(res, exitCode, rawOutput, parsed) {
  if (res.error) return true;
  if (exitCode === 0) return false;
  if (parsed.verdict !== null) return false;
  if (!rawOutput) return true;
  return UNAVAILABLE_RE.test(rawOutput);
}

function makeReportPath(root, stage, tag) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = randomBytes(3).toString('hex');
  const reportRel = `.dsh/logs/audit-${stage}-${sanitizeSegment(tag || 'unknown')}-${stamp}-${rand}.md`;
  return { reportRel, reportAbs: resolve(root, reportRel) };
}

function writeReportFile(reportAbs, headerLines, body) {
  mkdirSync(dirname(reportAbs), { recursive: true });
  const content = [...headerLines, '', '---', '', body || '(empty output)', ''].join('\n');
  writeFileSync(reportAbs, content, 'utf8');
}

function substituteArgs(templateArgs, vars) {
  return templateArgs.map((arg) =>
    String(arg)
      .replaceAll('{{model}}', vars.model)
      .replaceAll('{{workspace}}', vars.workspace)
      .replaceAll('{{prompt}}', vars.prompt)
      .replaceAll('{{stage}}', vars.stage),
  );
}

function runFallbackCoordinator({ root, stage, authorModel, specRel, changed, fullPrompt, reason }) {
  const snap = workspaceSnapshot(root);
  const { reportRel, reportAbs } = makeReportPath(root, stage, 'fallback-coordinator');
  const changedList = changed.length > 0
    ? changed.map((c) => `- ${c.status.trim()} ${c.path}`).join('\n')
    : '- (clean working tree)';

  writeReportFile(
    reportAbs,
    [
      '# Audit Fallback Handoff (Coordinator)',
      `- Stage: ${stage}`,
      `- Mode: FALLBACK-COORDINATOR (${reason})`,
      `- Author: ${authorModel || '(unspecified)'}`,
      `- Snapshot: ${snap}`,
      ...(specRel ? [`- Spec: ${specRel}`] : []),
    ],
    `## Changed Files\n\n${changedList}\n\n## Audit Focus\n\n${fullPrompt}`,
  );

  const mode = `FALLBACK-COORDINATOR (${reason})`;
  const issues = ['[Info] Heterogeneous auditor unavailable; coordinator assumes audit responsibility (1+1 diff + high-risk seams).'];
  const text = formatAuditSummary({
    verdict: 'FALLBACK_COORDINATOR',
    mode,
    model: 'coordinator',
    authorModel: authorModel || '(unspecified)',
    snapshotStatus: `CLEAN (${snap.slice(0, 12)})`,
    issues,
    reportRel,
  });

  return {
    ok: false,
    verdict: 'FALLBACK_COORDINATOR',
    fallbackMode: 'coordinator',
    snapshotClean: true,
    reportRel,
    text,
  };
}

function runFallbackDsh({ root, stage, authorModel, fullPrompt, timeoutMs, fallbackCmd, fallbackArgs, reason }) {
  const { reportRel, reportAbs } = makeReportPath(root, stage, 'fallback-dsh');
  const beforeSnap = workspaceSnapshot(root);

  const cmd = fallbackCmd || DEFAULT_FALLBACK_DSH_CMD;
  const rawArgs = Array.isArray(fallbackArgs) && fallbackArgs.length > 0
    ? fallbackArgs
    : DEFAULT_FALLBACK_DSH_ARGS;
  const args = substituteArgs(rawArgs, {
    model: 'dsh-fallback',
    workspace: root,
    prompt: fullPrompt,
    stage,
  });

  const startedAt = Date.now();
  const res = spawnCrossPlatform(cmd, args, {
    cwd: root,
    input: fullPrompt,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;

  const afterSnap = workspaceSnapshot(root);
  const snapshotClean = beforeSnap === afterSnap;
  const snapshotStatus = snapshotClean ? 'CLEAN' : 'DIRTY';

  const rawOutput = [res.stdout ?? '', res.stderr ?? '', res.error ? `SPAWN_ERROR: ${res.error.message}` : '']
    .filter(Boolean)
    .join('\n')
    .trim();

  const exitCode = res.error ? 1 : (res.status ?? 1);
  const parsed = parseAuditorOutput(rawOutput);
  const issues = [...parsed.issues];
  let verdict = parsed.verdict ?? 'BLOCK';

  if (exitCode !== 0) {
    verdict = 'BLOCK';
    const firstLine = rawOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? `exit=${exitCode}`;
    issues.unshift(`[High] Fallback dsh auditor failed (exit=${exitCode}): ${firstLine.slice(0, 140)}`);
  } else if (parsed.verdict === null) {
    verdict = 'BLOCK';
    issues.unshift('[High] Fallback dsh auditor omitted structured "AUDIT: PASS | BLOCK" verdict (fail-closed).');
  }

  if (!snapshotClean) {
    verdict = 'BLOCK';
    issues.unshift('[High] Read-only invariant violated during fallback dsh audit: workspace snapshot changed.');
  }

  const mode = `FALLBACK-DSH (${reason})`;
  writeReportFile(
    reportAbs,
    [
      '# Audit Report (Fallback: Read-Only DSH)',
      `- Stage: ${stage}`,
      `- Mode: ${mode}`,
      `- Runner: ${cmd}`,
      `- Author: ${authorModel || '(unspecified)'}`,
      `- Snapshot: ${snapshotStatus} (before=${beforeSnap.slice(0, 12)}, after=${afterSnap.slice(0, 12)})`,
      `- Exit: ${exitCode} (${durationMs}ms)`,
      `- Verdict: ${verdict}`,
    ],
    rawOutput,
  );

  const text = formatAuditSummary({
    verdict,
    mode,
    model: 'dsh-fallback',
    authorModel: authorModel || '(unspecified)',
    snapshotStatus,
    issues,
    reportRel,
  });

  return {
    ok: verdict === 'PASS' && snapshotClean,
    verdict,
    fallbackMode: 'dsh',
    snapshotClean,
    reportRel,
    text,
  };
}

/**
 * First-class heterogeneous audit with optional explicit/unavailability fallback:
 * 1. Enforces strict model-id mutual exclusion (`model !== authorModel`) in heterogeneous mode.
 * 2. Runs in an isolated read-only session with its own unique report file.
 * 3. Compares full workspace snapshot BEFORE and AFTER auditor execution (before writing report).
 *    Any side-effect write marks `SNAPSHOT: DIRTY` and forces `AUDIT: BLOCK`.
 * 4. If no heterogeneous auditor is available (unconfigured, unavailable/quota exhausted, or
 *    explicit `--fallback-now`), falls back transparently to isolated read-only `dsh` or
 *    `coordinator` handoff (`MODE: FALLBACK-*`) without ever spoofing a heterogeneous audit.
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

  const fallbackPolicy = normalizeFallback(options.fallback ?? cfg.auditor?.fallback ?? 'none');
  const fallbackNow = options.fallbackNow ? normalizeFallback(options.fallbackNow) : null;
  const fallbackCmd = options.fallbackCmd ?? cfg.auditor?.fallbackCmd ?? DEFAULT_FALLBACK_DSH_CMD;
  const fallbackArgs = Array.isArray(options.fallbackArgs) && options.fallbackArgs.length > 0
    ? options.fallbackArgs
    : (cfg.auditor?.fallbackArgs ?? DEFAULT_FALLBACK_DSH_ARGS);

  let specRel = null;
  if (options.spec) {
    specRel = normalizeRel(root, options.spec);
  }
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

  const dispatchFallback = (target, reason) => {
    if (target === 'dsh') {
      return runFallbackDsh({ root, stage, authorModel, fullPrompt, timeoutMs, fallbackCmd, fallbackArgs, reason });
    }
    if (target === 'coordinator') {
      return runFallbackCoordinator({ root, stage, authorModel, specRel, changed, fullPrompt, reason });
    }
    return null;
  };

  // Explicit direct fallback (skip heterogeneous auditor, 0 external quota used).
  if (fallbackNow && fallbackNow !== 'none') {
    return dispatchFallback(fallbackNow, 'explicit fallback requested');
  }

  // Unconfigured heterogeneous auditor -> route to fallback if configured.
  const noHeteroConfigured = !customCmd && (auditorTool.toLowerCase() === 'none' || auditorModel === '');
  if (noHeteroConfigured && fallbackPolicy !== 'none') {
    return dispatchFallback(fallbackPolicy, 'no heterogeneous auditor configured');
  }

  const { reportRel, reportAbs } = makeReportPath(root, stage, auditorModel || 'unknown');

  // Iron Law #1: strict model-id mutual exclusion (fail closed, zero quota spent).
  if (!authorModel || !auditorModel) {
    const issues = ['[High] Both --author-model and --model (or config defaults) are required for model-id mutex check.'];
    writeReportFile(
      reportAbs,
      [`# Audit Blocked (${stage})`, `Author: ${authorModel || '(missing)'}`, `Auditor: ${auditorModel || '(missing)'}`],
      issues[0],
    );
    const text = formatAuditSummary({
      verdict: 'BLOCK',
      model: auditorModel || '(missing)',
      authorModel: authorModel || '(missing)',
      snapshotStatus: 'CLEAN',
      issues,
      reportRel,
    });
    return { ok: false, verdict: 'BLOCK', snapshotClean: true, reportRel, text };
  }

  if (normalizeModelId(authorModel) === normalizeModelId(auditorModel)) {
    const issues = [`[High] Model-id mutex violated: auditor "${auditorModel}" === author "${authorModel}".`];
    writeReportFile(
      reportAbs,
      [`# Audit Blocked (${stage})`, `Author: ${authorModel}`, `Auditor: ${auditorModel}`],
      issues[0],
    );
    const text = formatAuditSummary({
      verdict: 'BLOCK',
      model: auditorModel,
      authorModel,
      snapshotStatus: 'CLEAN',
      issues,
      reportRel,
    });
    return { ok: false, verdict: 'BLOCK', snapshotClean: true, reportRel, text };
  }

  // Iron Law #3 (before): capture read-only workspace snapshot BEFORE invoking auditor.
  const beforeSnap = workspaceSnapshot(root);

  let cmd;
  let args;
  if (customCmd) {
    cmd = customCmd;
    args = substituteArgs(customCmdArgs, {
      model: auditorModel,
      workspace: root,
      prompt: fullPrompt,
      stage,
    });
  } else if (auditorTool === 'cursor-agent') {
    cmd = 'cursor-agent';
    args = ['--mode', 'ask', '--print', '--trust', '--model', auditorModel, '--workspace', root, fullPrompt];
  } else {
    throw new Error(`Unsupported auditor tool "${auditorTool}". Use "cursor-agent", "none", or pass --cmd.`);
  }

  const startedAt = Date.now();
  const res = spawnCrossPlatform(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;

  // Iron Law #3 (after): compare snapshot BEFORE writing `.dsh/logs/audit-*.md`.
  const afterSnap = workspaceSnapshot(root);
  const snapshotClean = beforeSnap === afterSnap;
  const snapshotStatus = snapshotClean ? 'CLEAN' : 'DIRTY';

  const rawOutput = [res.stdout ?? '', res.stderr ?? '', res.error ? `SPAWN_ERROR: ${res.error.message}` : '']
    .filter(Boolean)
    .join('\n')
    .trim();

  const exitCode = res.error ? 1 : (res.status ?? 1);
  const parsed = parseAuditorOutput(rawOutput);

  // Auto-fallback ONLY when workspace is still CLEAN and primary failed due to unavailability.
  if (snapshotClean && fallbackPolicy !== 'none' && isUnavailableFailure(res, exitCode, rawOutput, parsed)) {
    const firstErr = rawOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? `exit=${exitCode}`;
    const reason = `${auditorModel} unavailable: ${firstErr.slice(0, 80)}`;
    return dispatchFallback(fallbackPolicy, reason);
  }

  const issues = [...parsed.issues];
  let verdict = parsed.verdict ?? 'BLOCK';

  if (exitCode !== 0) {
    verdict = 'BLOCK';
    const firstLine = rawOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? `exit=${exitCode}`;
    issues.unshift(`[High] Auditor process failed (exit=${exitCode}): ${firstLine.slice(0, 140)}`);
  } else if (parsed.verdict === null) {
    verdict = 'BLOCK';
    issues.unshift('[High] Auditor output omitted structured "AUDIT: PASS | BLOCK" verdict (fail-closed).');
  }

  if (!snapshotClean) {
    verdict = 'BLOCK';
    issues.unshift('[High] Read-only invariant violated: workspace snapshot changed during audit (audit invalid).');
  }

  writeReportFile(
    reportAbs,
    [
      '# Heterogeneous Audit Report',
      `- Stage: ${stage}`,
      `- Auditor: ${auditorModel} (${customCmd ?? auditorTool})`,
      `- Author: ${authorModel}`,
      `- Snapshot: ${snapshotStatus} (before=${beforeSnap.slice(0, 12)}, after=${afterSnap.slice(0, 12)})`,
      `- Exit: ${exitCode} (${durationMs}ms)`,
      `- Verdict: ${verdict}`,
    ],
    rawOutput,
  );

  const text = formatAuditSummary({
    verdict,
    model: auditorModel,
    authorModel,
    snapshotStatus,
    issues,
    reportRel,
  });

  return {
    ok: verdict === 'PASS' && snapshotClean,
    verdict,
    snapshotClean,
    reportRel,
    text,
  };
}
