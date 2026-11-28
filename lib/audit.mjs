import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listChangedFiles, normalizeRel, workspaceSnapshot } from './git.mjs';
import { loadConfig, sanitizeSegment, spawnCrossPlatform } from './run.mjs';

export const DEFAULT_AUDITOR_TOOL = 'cursor-agent';
export const DEFAULT_AUDITOR_MODEL = 'grok-4.7-xhigh-fast';

function normalizeModelId(id) {
  return String(id ?? '').trim().toLowerCase();
}

function formatAuditSummary({ verdict, model, authorModel, snapshotStatus, issues, reportRel }) {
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

function buildAuditPrompt({ root, stage, specRel, customPrompt, changed }) {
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

  void root;
  return parts.join('\n\n');
}

/**
 * First-class heterogeneous audit:
 * 1. Enforces strict model-id mutual exclusion (`model !== authorModel`).
 * 2. Runs in an isolated read-only session with its own unique report file.
 * 3. Compares full workspace snapshot BEFORE and AFTER auditor execution (before writing report).
 *    Any side-effect write marks `SNAPSHOT: DIRTY` and forces `AUDIT: BLOCK`.
 * 4. Writes full report to `.dsh/logs/audit-<stage>-<model>-<ts>.md` and returns only a 5-line verdict.
 */
export function runHeterogeneousAudit(root, options = {}) {
  const cfg = loadConfig(root);
  const stage = sanitizeSegment(options.stage ?? 'adhoc');
  const authorModel = String(options.authorModel ?? cfg.defaults?.authorModel ?? '').trim();
  const auditorModel = String(options.model ?? cfg.auditor?.model ?? DEFAULT_AUDITOR_MODEL).trim();
  const auditorTool = String(options.auditor ?? cfg.auditor?.tool ?? DEFAULT_AUDITOR_TOOL).trim();
  const customCmd = options.cmd ?? cfg.auditor?.cmd ?? null;
  const customCmdArgs = Array.isArray(options.cmdArgs) && options.cmdArgs.length > 0
    ? options.cmdArgs
    : (cfg.auditor?.args ?? []);
  const rawTimeout = Number(options.timeoutMs ?? cfg.auditor?.timeoutMs ?? 300_000);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 300_000;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = randomBytes(3).toString('hex');
  const reportRel = `.dsh/logs/audit-${stage}-${sanitizeSegment(auditorModel || 'unknown')}-${stamp}-${rand}.md`;
  const reportAbs = resolve(root, reportRel);

  const writeReport = (headerLines, body) => {
    mkdirSync(dirname(reportAbs), { recursive: true });
    const content = [...headerLines, '', '---', '', body || '(empty output)', ''].join('\n');
    writeFileSync(reportAbs, content, 'utf8');
  };

  // Iron Law #1: strict model-id mutual exclusion (fail closed, zero quota spent).
  if (!authorModel || !auditorModel) {
    const issues = ['[High] Both --author-model and --model (or config defaults) are required for model-id mutex check.'];
    writeReport([`# Audit Blocked (${stage})`, `Author: ${authorModel || '(missing)'}`, `Auditor: ${auditorModel || '(missing)'}`], issues[0]);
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
    writeReport([`# Audit Blocked (${stage})`, `Author: ${authorModel}`, `Auditor: ${auditorModel}`], issues[0]);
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
  const fullPrompt = buildAuditPrompt({ root, stage, specRel, customPrompt, changed });

  // Iron Law #3 (before): capture read-only workspace snapshot BEFORE invoking auditor.
  const beforeSnap = workspaceSnapshot(root);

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
    cmd = 'cursor-agent';
    args = ['--mode', 'ask', '--print', '--trust', '--model', auditorModel, '--workspace', root, fullPrompt];
  } else {
    throw new Error(`Unsupported auditor tool "${auditorTool}". Use "cursor-agent" or pass --cmd.`);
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

  writeReport(
    [
      `# Heterogeneous Audit Report`,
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
