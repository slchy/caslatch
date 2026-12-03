import { createInterface } from 'node:readline';
import { repoRoot, workspaceSnapshot } from './git.mjs';
import { checkLocksAndBoundary, lockFiles, unlockFiles } from './lock.mjs';
import { runConfiguredGates, runLoggedCommand } from './run.mjs';
import { runHeterogeneousAudit } from './audit.mjs';

const SERVER_INFO = { name: 'caslatch', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'caslatch_lock',
    description: 'Lock or unlock slice spec/test files in .dsh/lock.json using SHA-256 hashes (no intermediate git commits).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Target repository directory (defaults to process cwd).' },
        action: { type: 'string', enum: ['lock', 'unlock'], description: 'lock (default) or unlock.' },
        kind: { type: 'string', enum: ['spec', 'test', 'all'], description: 'spec or test (or all for unlock).' },
        files: { type: 'array', items: { type: 'string' }, description: 'Relative file paths to lock.' },
        append: { type: 'boolean', description: 'Append to existing lock set instead of replacing.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'caslatch_check',
    description: 'Run CAS verification on spec/test locks and optional write whitelist; on PASS returns 1 random changed file plus merged must-inspect paths for 1+1+n spot-check.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        allow: { type: 'array', items: { type: 'string' }, description: 'Allowed write paths (exact files or trailing-slash dir prefixes).' },
        mustInspect: { type: 'array', items: { type: 'string' }, description: 'Explicit external must-inspect paths (merged with .dsh/must-inspect.json and probe hints).' },
        diffHints: { type: 'boolean', description: 'Set false to disable probe-derived diff hints.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'caslatch_snap',
    description: 'Capture a read-only workspace SHA-256 fingerprint or compare against an expected snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        expect: { type: 'string', description: 'Optional expected snapshot SHA-256 to verify CLEAN/DIRTY.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'caslatch_gate',
    description: 'Run configured project gates (agents/caslatch.json) or one ad-hoc command; writes full logs to .dsh/logs/ and returns 1-line verdicts.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        only: { type: 'array', items: { type: 'string' }, description: 'Subset of configured gate names to run.' },
        keepGoing: { type: 'boolean', description: 'Continue running remaining gates after a failure.' },
        name: { type: 'string', description: 'Log name for a single ad-hoc command (requires cmd).' },
        cmd: { type: 'string', description: 'Executable for an ad-hoc command.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the ad-hoc command.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'caslatch_audit',
    description: 'Run a one-shot read-only heterogeneous audit enforcing model-id mutex, isolated report logging, and before/after snapshot verification. Returns AUDIT: PASS | BLOCK | UNAVAILABLE.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        stage: { type: 'string', description: 'Audit stage label (e.g. gate0, gate1, gate2, adhoc).' },
        authorModel: { type: 'string', description: 'Author model id (must differ from auditor model).' },
        model: { type: 'string', description: 'Auditor model id (defaults to config or gpt-6.2-sol).' },
        auditor: { type: 'string', description: 'Auditor tool adapter (default: codex, cursor-agent, or none).' },
        reasoningEffort: { type: 'string', description: 'Reasoning effort for codex auditor (defaults to config or xhigh).' },
        spec: { type: 'string', description: 'Optional slice spec file path.' },
        prompt: { type: 'string', description: 'Optional custom focus prompt.' },
        promptFile: { type: 'string', description: 'Optional file containing custom focus prompt.' },
        contract: { type: 'string', description: 'Optional architecture contract file (auto-detects ARCH_CONTRACT.md; pass empty string to disable).' },
        diffHints: { type: 'boolean', description: 'Set false to omit navigation-only diff hints from the audit prompt.' },
        cmd: { type: 'string', description: 'Optional custom auditor executable override.' },
        cmdArgs: { type: 'array', items: { type: 'string' }, description: 'Arguments template for custom cmd ({{model}}, {{workspace}}, {{prompt}}, {{stage}}).' },
        timeoutMs: { type: 'number', description: 'Audit timeout in ms (default 600000).' },
      },
      additionalProperties: false,
    },
  },
];

function toolResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function executeTool(name, args = {}) {
  try {
    const root = repoRoot(typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd : process.cwd());
    switch (name) {
      case 'caslatch_lock': {
        const action = args.action ?? 'lock';
        if (action === 'unlock') {
          const res = unlockFiles(root, args.kind ?? 'all');
          return toolResult(`UNLOCKED: ${res.kind}`);
        }
        const res = lockFiles(root, args.kind, args.files ?? [], { append: args.append === true });
        return toolResult(`LOCKED ${res.kind}: ${res.count} file(s) (${res.files.join(', ')})`);
      }
      case 'caslatch_check': {
        const allow = Array.isArray(args.allow) ? args.allow : null;
        const mustInspect = Array.isArray(args.mustInspect) ? args.mustInspect : [];
        const res = checkLocksAndBoundary(root, { allow, mustInspect, diffHints: args.diffHints !== false });
        return toolResult(res.line, !res.ok);
      }
      case 'caslatch_snap': {
        const actual = workspaceSnapshot(root);
        if (typeof args.expect !== 'string' || args.expect === '') {
          return toolResult(actual);
        }
        const clean = actual === args.expect;
        const line = clean
          ? `SNAPSHOT: CLEAN (${actual.slice(0, 12)})`
          : `SNAPSHOT: DIRTY (expected=${args.expect.slice(0, 12)}, actual=${actual.slice(0, 12)})`;
        return toolResult(line, !clean);
      }
      case 'caslatch_gate': {
        if (typeof args.cmd === 'string' && args.cmd.trim() !== '') {
          const runName = typeof args.name === 'string' && args.name.trim() !== '' ? args.name : 'run';
          const res = runLoggedCommand(root, runName, args.cmd, Array.isArray(args.args) ? args.args : []);
          return toolResult(res.line, !res.ok);
        }
        const res = runConfiguredGates(root, {
          keepGoing: args.keepGoing === true,
          only: Array.isArray(args.only) && args.only.length > 0 ? args.only : null,
        });
        const lines = [...res.results.map((r) => r.line), res.summary].join('\n');
        return toolResult(lines, !res.ok);
      }
      case 'caslatch_audit': {
        const res = runHeterogeneousAudit(root, args);
        return toolResult(res.text, !res.ok);
      }
      default:
        return toolResult(`Unknown tool: ${name}`, true);
    }
  } catch (error) {
    return toolResult(`ERROR: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

export function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return null;
  }
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    case 'tools/call': {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      return { jsonrpc: '2.0', id, result: executeTool(toolName, toolArgs) };
    }
    default:
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${String(method)}` },
      };
  }
}

export function startMcpStdioServer(input = process.stdin, output = process.stdout) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (error) {
      output.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${error.message}` },
      })}\n`);
      return;
    }
    const reply = handleJsonRpcMessage(msg);
    if (reply !== null) {
      output.write(`${JSON.stringify(reply)}\n`);
    }
  });
  return rl;
}
