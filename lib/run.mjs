import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';

export const CONFIG_REL = 'agents/caslatch.json';

export function loadConfig(root) {
  const abs = resolve(root, CONFIG_REL);
  if (!existsSync(abs)) {
    return {};
  }
  return JSON.parse(readFileSync(abs, 'utf8'));
}

export function sanitizeSegment(raw) {
  return String(raw).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
}

function quoteCmdToken(token) {
  const str = String(token).replace(/\r?\n/g, ' ');
  if (str === '') return '""';
  if (!/[\s"&|<>^()]/.test(str)) return str;
  return `"${str.replaceAll('"', '""')}"`;
}

/**
 * Resolves a command cleanly across Windows (.ps1 / .cmd / .bat / .exe) and POSIX.
 * Avoids Node 22+ Windows EINVAL/DEP0190 on `.cmd` and ENOENT on PowerShell `.ps1` shims.
 */
export function spawnCrossPlatform(cmd, args, options = {}) {
  if (process.platform !== 'win32') {
    return spawnSync(cmd, args, options);
  }

  let resolved = cmd;
  const lower = cmd.toLowerCase();
  if (!lower.endsWith('.exe') && !lower.endsWith('.cmd') && !lower.endsWith('.bat') && !lower.endsWith('.ps1')) {
    const where = spawnSync('where.exe', [cmd], { encoding: 'utf8' });
    if (where.status === 0 && where.stdout) {
      const candidates = where.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const preferred = candidates.find((c) => c.toLowerCase().endsWith('.exe'))
        ?? candidates.find((c) => c.toLowerCase().endsWith('.cmd'))
        ?? candidates.find((c) => c.toLowerCase().endsWith('.bat'))
        ?? candidates.find((c) => c.toLowerCase().endsWith('.ps1'))
        ?? candidates[0];
      if (preferred) {
        resolved = preferred;
      }
    }
  }

  const ext = extname(resolved).toLowerCase();
  if (ext === '.ps1') {
    return spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
      options,
    );
  }
  if (ext === '.cmd' || ext === '.bat') {
    const cmdLine = [quoteCmdToken(resolved), ...args.map(quoteCmdToken)].join(' ');
    return spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `"${cmdLine}"`],
      { ...options, windowsVerbatimArguments: true },
    );
  }
  return spawnSync(resolved, args, options);
}

function firstErrorLine(output) {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hit = lines.find((line) =>
    /^(error|fail|✖|AssertionError|TypeError|SyntaxError|ReferenceError|ERR_|FAIL:)/i.test(line)
    || /\berror\s+TS\d+:/i.test(line)
    || /failing tests:/i.test(line),
  );
  return (hit ?? lines[lines.length - 1] ?? 'non-zero exit').slice(0, 180);
}

/**
 * Runs one gate command, writes complete stdout+stderr to `.dsh/logs/<name>.log`,
 * and returns a concise 1-line summary for the coordinator.
 */
export function runLoggedCommand(root, name, cmd, args = [], { env } = {}) {
  const safeName = sanitizeSegment(name);
  const logRel = `.dsh/logs/${safeName}.log`;
  const logAbs = resolve(root, logRel);
  mkdirSync(dirname(logAbs), { recursive: true });

  const startedAt = Date.now();
  const res = spawnCrossPlatform(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const durationMs = Date.now() - startedAt;

  const combined = [
    `$ ${[cmd, ...args].join(' ')}`,
    res.stdout ?? '',
    res.stderr ?? '',
    res.error ? `SPAWN_ERROR: ${res.error.message}` : '',
  ].filter(Boolean).join('\n');

  writeFileSync(logAbs, `${combined}\n`, 'utf8');

  const exitCode = res.error ? 1 : (res.status ?? 1);
  const ok = exitCode === 0;
  const errSummary = ok ? '' : firstErrorLine(`${res.stdout ?? ''}\n${res.stderr ?? ''}\n${res.error?.message ?? ''}`);
  const line = ok
    ? `PASS (${name}, ${durationMs}ms, log: ${logRel})`
    : `FAIL (${name}, exit=${exitCode}, log: ${logRel}) | ${errSummary}`;

  return { ok, exitCode, durationMs, logRel, firstError: errSummary, line };
}

/**
 * Runs all configured gates from `agents/caslatch.json` (`gates: [{ name, cmd, args }]`).
 * Stops at first failure unless `keepGoing: true`.
 */
export function runConfiguredGates(root, { keepGoing = false, only = null } = {}) {
  const cfg = loadConfig(root);
  const gates = Array.isArray(cfg.gates) ? cfg.gates : [];
  const selected = only
    ? gates.filter((g) => only.includes(g.name))
    : gates;

  if (selected.length === 0) {
    throw new Error(`No gates configured in ${CONFIG_REL}${only ? ` matching ${only.join(', ')}` : ''}.`);
  }

  const results = [];
  for (const gate of selected) {
    const res = runLoggedCommand(root, gate.name, gate.cmd, gate.args ?? []);
    results.push({ name: gate.name, ...res });
    if (!res.ok && !keepGoing) {
      break;
    }
  }
  const failed = results.filter((r) => !r.ok);
  const ok = failed.length === 0;
  const summary = ok
    ? `GATES: PASS (${results.length}/${selected.length})`
    : `GATES: FAIL (${failed.map((f) => f.name).join(', ')})`;
  return { ok, results, summary };
}
