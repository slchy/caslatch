import { repoRoot, workspaceSnapshot } from './git.mjs';
import { checkLocksAndBoundary, lockFiles, unlockFiles } from './lock.mjs';
import { runConfiguredGates, runLoggedCommand } from './run.mjs';
import { runHeterogeneousAudit } from './audit.mjs';

const HELP = `caslatch — Optimistic-lock TDD gate & heterogeneous audit CLI

Usage:
  caslatch lock <spec|test> [--append] <files...>
  caslatch unlock [spec|test|all]
  caslatch check [--allow <files-or-dirs...>] [--must-inspect <files...>] [--no-diff-hints]
  caslatch snap [--expect <sha256>]
  caslatch run <name> -- <cmd> [args...]
  caslatch gate [--keep-going] [--only <names...>]
  caslatch audit [--stage <name>] [--author-model <id>] [--model <id>]
                 [--spec <file>] [--contract <file>] [--prompt <text> | --prompt-file <file>]
                 [--cmd <bin> [--cmd-arg <arg>...]] [--no-diff-hints]
`;

function collectListFlag(args, startIndex) {
  const items = [];
  let i = startIndex;
  while (i < args.length && !args[i].startsWith('--')) {
    items.push(args[i]);
    i += 1;
  }
  return { items, nextIndex: i };
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  try {
    const root = repoRoot(cwd);
    if (cmd === 'lock') {
      const kind = rest[0];
      let append = false;
      const files = [];
      for (const arg of rest.slice(1)) {
        if (arg === '--append') append = true;
        else files.push(arg);
      }
      const res = lockFiles(root, kind, files, { append });
      console.log(`LOCKED ${res.kind}: ${res.count} file(s) (${res.files.join(', ')})`);
      return 0;
    }

    if (cmd === 'unlock') {
      const kind = rest[0] ?? 'all';
      const res = unlockFiles(root, kind);
      console.log(`UNLOCKED: ${res.kind}`);
      return 0;
    }

    if (cmd === 'check') {
      let allow = null;
      let mustInspect = [];
      let diffHints = true;
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--allow') {
          const collected = collectListFlag(rest, i + 1);
          allow = [...(allow ?? []), ...collected.items];
          i = collected.nextIndex - 1;
        } else if (rest[i] === '--must-inspect') {
          const collected = collectListFlag(rest, i + 1);
          mustInspect = [...mustInspect, ...collected.items];
          i = collected.nextIndex - 1;
        } else if (rest[i] === '--no-diff-hints') {
          diffHints = false;
        } else {
          throw new Error(`Unknown option for check: ${rest[i]}`);
        }
      }
      const res = checkLocksAndBoundary(root, { allow, mustInspect, diffHints });
      console.log(res.line);
      return res.ok ? 0 : 1;
    }

    if (cmd === 'snap') {
      let expect = null;
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--expect') {
          expect = rest[i + 1] ?? '';
          i += 1;
        } else {
          throw new Error(`Unknown option for snap: ${rest[i]}`);
        }
      }
      const actual = workspaceSnapshot(root);
      if (expect === null) {
        console.log(actual);
        return 0;
      }
      const clean = actual === expect;
      console.log(clean ? `SNAPSHOT: CLEAN (${actual.slice(0, 12)})` : `SNAPSHOT: DIRTY (expected=${expect.slice(0, 12)}, actual=${actual.slice(0, 12)})`);
      return clean ? 0 : 1;
    }

    if (cmd === 'run') {
      const sep = rest.indexOf('--');
      if (sep < 1 || sep === rest.length - 1) {
        throw new Error('Usage: caslatch run <name> -- <cmd> [args...]');
      }
      const name = rest[0];
      const [bin, ...binArgs] = rest.slice(sep + 1);
      const res = runLoggedCommand(root, name, bin, binArgs);
      console.log(res.line);
      return res.ok ? 0 : 1;
    }

    if (cmd === 'gate') {
      let keepGoing = false;
      let only = null;
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--keep-going') {
          keepGoing = true;
        } else if (rest[i] === '--only') {
          const collected = collectListFlag(rest, i + 1);
          only = [...(only ?? []), ...collected.items];
          i = collected.nextIndex - 1;
        } else {
          throw new Error(`Unknown option for gate: ${rest[i]}`);
        }
      }
      const res = runConfiguredGates(root, { keepGoing, only });
      for (const item of res.results) {
        console.log(item.line);
      }
      console.log(res.summary);
      return res.ok ? 0 : 1;
    }

    if (cmd === 'audit') {
      const opts = {};
      const cmdArgs = [];
      for (let i = 0; i < rest.length; i += 1) {
        const flag = rest[i];
        if (flag === '--stage') { opts.stage = rest[++i]; }
        else if (flag === '--author-model') { opts.authorModel = rest[++i]; }
        else if (flag === '--model') { opts.model = rest[++i]; }
        else if (flag === '--auditor') { opts.auditor = rest[++i]; }
        else if (flag === '--reasoning-effort') { opts.reasoningEffort = rest[++i]; }
        else if (flag === '--spec') { opts.spec = rest[++i]; }
        else if (flag === '--contract') { opts.contract = rest[++i]; }
        else if (flag === '--prompt') { opts.prompt = rest[++i]; }
        else if (flag === '--prompt-file') { opts.promptFile = rest[++i]; }
        else if (flag === '--cmd') { opts.cmd = rest[++i]; }
        else if (flag === '--cmd-arg') { cmdArgs.push(rest[++i]); }
        else if (flag === '--timeout-ms') { opts.timeoutMs = Number(rest[++i]); }
        else if (flag === '--no-diff-hints') { opts.diffHints = false; }
        else { throw new Error(`Unknown option for audit: ${flag}`); }
      }
      if (cmdArgs.length > 0) {
        opts.cmdArgs = cmdArgs;
      }
      const res = runHeterogeneousAudit(root, opts);
      console.log(res.text);
      return res.ok ? 0 : 1;
    }

    throw new Error(`Unknown subcommand: ${cmd}`);
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
