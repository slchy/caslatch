import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

const MCP_BIN = resolve(import.meta.dirname, '../bin/caslatch-mcp.mjs');

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'caslatch-mcp-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@caslatch.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Caslatch Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, '.gitignore'), '.dsh/\nagents/.upstream/\n', 'utf8');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'src/a.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(dir, 'docs/spec.md'), '# S1\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

class McpTestClient {
  constructor() {
    this.proc = spawn(process.execPath, [MCP_BIN], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.pending = new Map();
    this.nextId = 1;
    const rl = createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`Timeout waiting for MCP response to ${method}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
      });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

test('caslatch stdio MCP server serves all 5 tools cleanly over JSON-RPC 2.0', async () => {
  const repo = makeTempRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'caslatch-mcp-fake-'));
  const client = new McpTestClient();
  try {
    const init = await client.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test' } });
    assert.equal(init.result.serverInfo.name, 'caslatch');
    assert.ok(init.result.capabilities.tools);

    client.notify('notifications/initialized');
    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await client.request('tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'caslatch_lock',
      'caslatch_check',
      'caslatch_snap',
      'caslatch_gate',
      'caslatch_audit',
    ]);

    // 1. caslatch_lock
    const lockRes = await client.request('tools/call', {
      name: 'caslatch_lock',
      arguments: { cwd: repo, kind: 'spec', files: ['docs/spec.md'] },
    });
    assert.equal(lockRes.result.isError, undefined);
    assert.match(lockRes.result.content[0].text, /LOCKED spec: 1 file/);

    // 2. caslatch_check (PASS + RANDOM_SPOT_CHECK)
    writeFileSync(join(repo, 'src/a.js'), 'export const a = 2;\n', 'utf8');
    const checkOk = await client.request('tools/call', {
      name: 'caslatch_check',
      arguments: { cwd: repo, allow: ['src/a.js'] },
    });
    assert.equal(checkOk.result.isError, undefined);
    assert.match(checkOk.result.content[0].text, /^PASS \| RANDOM_SPOT_CHECK: src\/a\.js/);

    const checkFail = await client.request('tools/call', {
      name: 'caslatch_check',
      arguments: { cwd: repo, allow: ['src/other.js'] },
    });
    assert.equal(checkFail.result.isError, true);
    assert.match(checkFail.result.content[0].text, /OUT_OF_BOUNDS\(src\/a\.js\)/);

    // 3. caslatch_snap
    const snap1 = await client.request('tools/call', { name: 'caslatch_snap', arguments: { cwd: repo } });
    const hash = snap1.result.content[0].text.trim();
    assert.match(hash, /^[0-9a-f]{64}$/);

    const snapClean = await client.request('tools/call', {
      name: 'caslatch_snap',
      arguments: { cwd: repo, expect: hash },
    });
    assert.equal(snapClean.result.isError, undefined);
    assert.match(snapClean.result.content[0].text, /^SNAPSHOT: CLEAN/);

    writeFileSync(join(repo, 'src/a.js'), 'export const a = 3;\n', 'utf8');
    const snapDirty = await client.request('tools/call', {
      name: 'caslatch_snap',
      arguments: { cwd: repo, expect: hash },
    });
    assert.equal(snapDirty.result.isError, true);
    assert.match(snapDirty.result.content[0].text, /^SNAPSHOT: DIRTY/);

    // 4. caslatch_gate (ad-hoc command)
    const gateRes = await client.request('tools/call', {
      name: 'caslatch_gate',
      arguments: { cwd: repo, name: 'smoke', cmd: process.execPath, args: ['-e', 'console.log("ok")'] },
    });
    assert.equal(gateRes.result.isError, undefined);
    assert.match(gateRes.result.content[0].text, /^PASS \(smoke,/);

    // 5. caslatch_audit (mutex block + mock pass)
    const fakeAuditor = join(helperDir, 'pass.mjs');
    writeFileSync(fakeAuditor, `console.log('AUDIT: PASS\\nISSUES: 无');\n`, 'utf8');

    const auditMutex = await client.request('tools/call', {
      name: 'caslatch_audit',
      arguments: {
        cwd: repo,
        stage: 'gate2',
        authorModel: 'deepseek-flash',
        model: 'deepseek-flash',
        cmd: process.execPath,
        cmdArgs: [fakeAuditor],
      },
    });
    assert.equal(auditMutex.result.isError, true);
    assert.match(auditMutex.result.content[0].text, /Model-id mutex violated/);

    const auditPass = await client.request('tools/call', {
      name: 'caslatch_audit',
      arguments: {
        cwd: repo,
        stage: 'gate2',
        authorModel: 'deepseek-flash',
        model: 'grok-4.7-xhigh-fast',
        cmd: process.execPath,
        cmdArgs: [fakeAuditor],
      },
    });
    assert.equal(auditPass.result.isError, undefined);
    assert.match(auditPass.result.content[0].text, /^AUDIT: PASS\nMODEL: grok-4\.7-xhigh-fast/);

    // Unconfigured auditor via MCP returns AUDIT: UNAVAILABLE
    const auditUnavailable = await client.request('tools/call', {
      name: 'caslatch_audit',
      arguments: {
        cwd: repo,
        stage: 'gate2',
        authorModel: 'deepseek-flash',
        auditor: 'none',
        model: '',
      },
    });
    assert.equal(auditUnavailable.result.isError, true);
    assert.match(auditUnavailable.result.content[0].text, /^AUDIT: UNAVAILABLE\n/);

    // Error resilience: invalid cwd returns isError without killing server
    const badCwd = await client.request('tools/call', {
      name: 'caslatch_snap',
      arguments: { cwd: join(repo, 'does-not-exist-xyz') },
    });
    assert.equal(badCwd.result.isError, true);
    const pingAfter = await client.request('ping');
    assert.deepEqual(pingAfter.result, {});
  } finally {
    client.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});
