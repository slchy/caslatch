import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isInternalPath, listChangedFiles, runGit } from './git.mjs';
import { loadConfig } from './run.mjs';

const MAX_BYTES = 512 * 1024;
const EXCERPT_MAX = 160;
const DEFAULT_EXCLUDE = Object.freeze([
  String.raw`\.(?:md|json|lock|ya?ml|txt|svg|png|jpe?g|gif|ico|woff2?|map|snap|csv)$`,
]);
const ESCAPE_RE = /\bas\s+any\b|@ts-ignore\b|#\s*type:\s*ignore\b/;
const BOOL_ARGS_RE = /\([^()[\]]*\b(?:true|false)\s*,\s*(?:true|false)\b[^()[\]]*\)/i;
const FALLBACK_RE = /(?:\?\?|\|\|)\s*(?:''|""|``|\[\s*\]|\{\s*\})|\breturn\s+(?:null|undefined|\[\s*\]|\{\s*\})|\bor\s+(?:''|""|\[\s*\]|\{\s*\})/g;
const CONTROL_RE = /^\s*(?:\}\s*)?(?:else\s+)?(if|elif|for|while|switch|match)\b/;
const OPEN_BLOCK_RE = /(?:\{\s*(?:\/\/.*)?$|:\s*(?:#.*)?$)/;

export const DEFAULT_HINT_RULES = Object.freeze({
  enabled: true,
  minScore: 3,
  maxMustInspect: 2,
  spikeThreshold: 5,
  minNestingDepth: 4,
  excludePatterns: DEFAULT_EXCLUDE,
  weights: Object.freeze({
    ESCAPE: 2,
    EMPTY_CATCH: 2,
    SPIKE: 3,
    FORMAT_NOISE: 2,
    DEEP_NESTING: 2,
    BOOL_ARGS: 2,
  }),
});

function compilePatterns(value) {
  return (Array.isArray(value) ? value : [value])
    .filter((item) => item !== undefined && item !== null && item !== '')
    .map((item) => {
      if (item instanceof RegExp) return item;
      try { return new RegExp(String(item), 'i'); } catch { return null; }
    })
    .filter(Boolean);
}

function resolveOptions(root, options) {
  let configured = {};
  try {
    const cfg = loadConfig(root);
    if (cfg && typeof cfg.diffHints === 'object' && cfg.diffHints !== null) configured = cfg.diffHints;
  } catch { /* never block on malformed/missing config */ }
  const pick = (key) => (options[key] !== undefined ? options[key] : configured[key]);
  return {
    enabled: pick('enabled') !== false,
    minScore: Number(pick('minScore') ?? DEFAULT_HINT_RULES.minScore),
    maxMustInspect: Number(pick('maxMustInspect') ?? DEFAULT_HINT_RULES.maxMustInspect),
    spikeThreshold: Number(pick('spikeThreshold') ?? DEFAULT_HINT_RULES.spikeThreshold),
    minNestingDepth: Number(pick('minNestingDepth') ?? DEFAULT_HINT_RULES.minNestingDepth),
    disableRules: new Set(Array.isArray(pick('disableRules')) ? pick('disableRules') : []),
    weights: { ...DEFAULT_HINT_RULES.weights, ...(configured.weights ?? {}), ...(options.weights ?? {}) },
    excludePatterns: compilePatterns(pick('excludePatterns') ?? DEFAULT_EXCLUDE),
    patterns: (Array.isArray(pick('patterns')) ? pick('patterns') : []).flatMap((rule) => {
      if (!rule || !rule.name || !rule.pattern) return [];
      try {
        return [{
          name: String(rule.name),
          weight: Number(rule.weight ?? 2),
          regex: rule.pattern instanceof RegExp ? rule.pattern : new RegExp(String(rule.pattern), rule.flags ?? ''),
        }];
      } catch { return []; }
    }),
  };
}

function parseDiffPath(raw) {
  let value = raw.trim().split('\t')[0];
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value === '/dev/null') return null;
  return value.replace(/^[ab]\//, '').replaceAll('\\', '/');
}

/** Parses `git diff --unified=0` into per-file hunks of added lines and whitespace-noise flags. */
function parseDiff(stdout) {
  const files = new Map();
  let file = null;
  let hunk = null;
  let lineNo = 0;
  let removed = [];
  const finishHunk = () => {
    if (!file || !hunk) return;
    const minus = removed.join('').replace(/\s+/g, '');
    const plus = hunk.lines.map((item) => item.text).join('').replace(/\s+/g, '');
    hunk.noise = minus !== '' && minus === plus;
    if (hunk.lines.length > 0) {
      if (!files.has(file)) files.set(file, []);
      files.get(file).push(hunk);
    }
    hunk = null;
    removed = [];
  };
  for (const raw of stdout.split(/\r?\n/)) {
    if (raw.startsWith('diff --git ')) { finishHunk(); file = null; continue; }
    if (!hunk && raw.startsWith('+++ ')) { file = parseDiffPath(raw.slice(4)); continue; }
    if (raw.startsWith('@@')) {
      finishHunk();
      const match = /\+(\d+)/.exec(raw);
      lineNo = match ? Number(match[1]) : 0;
      hunk = file ? { start: lineNo, lines: [], noise: false } : null;
    } else if (hunk && raw.startsWith('+')) {
      hunk.lines.push({ line: lineNo, text: raw.slice(1) });
      lineNo += 1;
    } else if (hunk && raw.startsWith('-')) {
      removed.push(raw.slice(1));
    } else if (hunk && raw.startsWith(' ')) {
      lineNo += 1;
    }
  }
  finishHunk();
  return files;
}

function isExcluded(rel, patterns) {
  return isInternalPath(rel) || patterns.some((re) => { re.lastIndex = 0; return re.test(rel); });
}

function readUntracked(root, patterns) {
  const files = new Map();
  let entries;
  try { entries = listChangedFiles(root); } catch { return files; }
  for (const entry of entries) {
    if (entry.status !== '??' || isExcluded(entry.path, patterns)) continue;
    try {
      const abs = resolve(root, entry.path);
      const stat = lstatSync(abs);
      if (!stat.isFile() || stat.size > MAX_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      files.set(entry.path, [{
        start: 1,
        noise: false,
        lines: buf.toString('utf8').split(/\r?\n/).map((text, idx) => ({ line: idx + 1, text })),
      }]);
    } catch { /* skip unreadable files */ }
  }
  return files;
}

function indentWidth(text) {
  return (text.match(/^[ \t]*/)?.[0] ?? '').replaceAll('\t', '    ').length;
}

function isCommentOrBlank(trimmed) {
  return !trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

function isEmptySingleCatch(text) {
  return /catch\s*(?:\([^)]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}/.test(text)
    || /\bexcept\b[^:]*:\s*pass\b/.test(text);
}

function isEmptyMultilineCatch(lines, index) {
  const opener = lines[index].text;
  if (/^\s*except\b[^:]*:\s*(?:#.*)?$/.test(opener)) {
    const baseIndent = indentWidth(opener);
    const body = [];
    for (let i = index + 1; i < lines.length; i += 1) {
      const trimmed = lines[i].text.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (indentWidth(lines[i].text) <= baseIndent) break;
      body.push(trimmed.replace(/\s+#.*$/, ''));
    }
    return body.length === 1 && body[0] === 'pass';
  }
  if (!/catch\s*(?:\([^)]*\))?\s*\{\s*(?:(?:\/\/|\/\*).*)?$/.test(opener)) return false;
  const body = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    if (/^\s*\}/.test(lines[i].text)) {
      return body.join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').trim() === '';
    }
    body.push(lines[i].text);
  }
  return false;
}

function excerptOf(text) {
  const value = text.trim().replace(/\s+/g, ' ');
  return value.length > EXCERPT_MAX ? `${value.slice(0, EXCERPT_MAX - 1)}…` : value;
}

/** Formats probe output as a compact navigation map, never as findings. */
export function formatDiffHints(result) {
  const hints = Array.isArray(result?.hints) ? result.hints : [];
  if (hints.length === 0) return '';
  const lines = [
    'DIFF_HINTS (navigation only — verify against source, never report directly as findings)',
    ...hints.map((hint) => `${hint.file}:${hint.line} [${hint.rule}] ${hint.excerpt ?? ''}`.trimEnd()),
  ];
  if (Array.isArray(result.mustInspect) && result.mustInspect.length > 0) {
    const scores = new Map((result.fileScores ?? []).map((item) => [item.file, item.score]));
    lines.push(`HOTSPOTS: ${result.mustInspect.map((file) => `${file} (score ${scores.get(file) ?? '?'})`).join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * Read-only diff probe: scans added diff lines and untracked text files, emits
 * navigation hints, and never blocks (any internal failure yields an empty result).
 */
export function analyzeDiffHints(root, options = {}) {
  const empty = () => ({ hints: [], fileScores: [], mustInspect: [], formatted: '' });
  try {
    const cfg = resolveOptions(root, options);
    if (!cfg.enabled) return empty();

    const diffArgs = ['-c', 'core.quotePath=false', 'diff', 'HEAD', '--unified=0', '--no-color', '--no-ext-diff'];
    let diffRes = runGit(root, diffArgs);
    if (diffRes.status !== 0) {
      diffRes = runGit(root, ['-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '--no-ext-diff']);
    }
    const files = diffRes.status === 0 ? parseDiff(diffRes.stdout) : new Map();
    for (const [rel, hunks] of readUntracked(root, cfg.excludePatterns)) files.set(rel, hunks);

    const hints = [];
    const add = (file, line, rule, text, fallbackWeight) => {
      if (cfg.disableRules.has(rule)) return;
      const weight = Number(cfg.weights[rule] ?? fallbackWeight ?? 2);
      hints.push({ file, line, rule, weight, excerpt: excerptOf(text) });
    };

    for (const [file, hunks] of files) {
      if (isExcluded(file, cfg.excludePatterns)) continue;
      try {
        const stat = lstatSync(resolve(root, file));
        if (!stat.isFile() || stat.size > MAX_BYTES) continue;
      } catch { /* deleted paths have no added content */ }

      let spikeCount = 0;
      let spikeLine = null;
      let spikeText = '';
      for (const hunk of hunks) {
        if (hunk.noise) add(file, hunk.start, 'FORMAT_NOISE', hunk.lines[0]?.text ?? 'whitespace-only reformat');
        const ctrlStack = [];
        let deepest = null;
        for (let i = 0; i < hunk.lines.length; i += 1) {
          const { line, text } = hunk.lines[i];
          const matches = text.match(FALLBACK_RE);
          if (matches) {
            if (spikeLine === null) { spikeLine = line; spikeText = text; }
            spikeCount += matches.length;
          }
          if (ESCAPE_RE.test(text)) add(file, line, 'ESCAPE', text);
          if (BOOL_ARGS_RE.test(text)) add(file, line, 'BOOL_ARGS', text);
          if (isEmptySingleCatch(text) || isEmptyMultilineCatch(hunk.lines, i)) add(file, line, 'EMPTY_CATCH', text);
          for (const rule of cfg.patterns) {
            rule.regex.lastIndex = 0;
            if (rule.regex.test(text)) add(file, line, rule.name, text, rule.weight);
          }

          const trimmed = text.trim();
          if (!isCommentOrBlank(trimmed)) {
            const indent = indentWidth(text);
            while (ctrlStack.length > 0 && indent <= ctrlStack[ctrlStack.length - 1]) ctrlStack.pop();
            if (CONTROL_RE.test(text) && OPEN_BLOCK_RE.test(text)) {
              ctrlStack.push(indent);
              if (ctrlStack.length >= cfg.minNestingDepth && (!deepest || ctrlStack.length > deepest.depth)) {
                deepest = { line, depth: ctrlStack.length, text };
              }
            }
          }
        }
        if (deepest) add(file, deepest.line, 'DEEP_NESTING', deepest.text);
      }
      if (spikeLine !== null && spikeCount >= cfg.spikeThreshold) add(file, spikeLine, 'SPIKE', spikeText);
    }

    const scores = new Map();
    for (const hint of hints) scores.set(hint.file, (scores.get(hint.file) ?? 0) + hint.weight);
    const fileScores = [...scores.entries()]
      .map(([file, score]) => ({ file, score, rules: [...new Set(hints.filter((h) => h.file === file).map((h) => h.rule))] }))
      .sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    const mustInspect = fileScores.filter((item) => item.score >= cfg.minScore)
      .slice(0, cfg.maxMustInspect).map((item) => item.file);
    const result = { hints, fileScores, mustInspect, formatted: '' };
    result.formatted = formatDiffHints(result);
    return result;
  } catch {
    return empty();
  }
}
