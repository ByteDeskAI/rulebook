import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handleRpc, isReadOnlyMode, serveMcp } from '../lib/mcp.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SPEC_PATH = path.join(REPO_ROOT, 'operations.spec.json');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const VENDOR_PATH = path.join(REPO_ROOT, 'vendor.json');
const MCP_JSON_PATH = path.join(REPO_ROOT, '.mcp.json');
const ENTRY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'rulebook.mjs');

const SERVICE_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;
const OP_ID_RE = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_-]*)*$/;
const CLI_SEG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_ACCESS = new Set(['read', 'write', 'destructive']);

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-tck-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'workspace');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    RULEBOOK_HOME: path.join(root, 'config'),
    HARNESS_SPI_HOME: path.join(root, 'spi'),
    RULEBOOK_NO_AUTO_BOOTSTRAP: '1',
    RULEBOOK_NO_OPTIMIZE_HINTS: '1',
  };
  return { root, repo, env };
}

function runStdioRpc(command, args, requests, { cwd, env }) {
  const input = `${requests.map((r) => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n')}\n`;
  const run = spawnSync(command, args, {
    input,
    encoding: 'utf8',
    cwd,
    env,
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(run.status, 0, `Process exited ${run.status}: ${run.stderr}`);
  const lines = run.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// Layer 1 & 4: OperationSpec v1 structural validation & Golden Schema Parity
// ---------------------------------------------------------------------------

test('Layer 1: operations.spec.json conforms to OperationSpec v1 and is vendored', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const spec = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'));
  const vendor = JSON.parse(fs.readFileSync(VENDOR_PATH, 'utf8'));

  assert.deepEqual(Object.keys(spec).sort(), ['operations', 'service', 'specVersion']);
  assert.equal(spec.specVersion, '1.0.0');

  assert.equal(typeof spec.service, 'object');
  assert.ok(SERVICE_NAME_RE.test(spec.service.name), `Invalid service.name: ${spec.service.name}`);
  assert.ok(TOOL_NAME_RE.test(spec.service.toolPrefix), `Invalid service.toolPrefix: ${spec.service.toolPrefix}`);
  assert.equal(spec.service.version, pkg.version);
  for (const k of Object.keys(spec.service)) {
    assert.ok(['name', 'toolPrefix', 'version', 'description'].includes(k), `Unexpected service key: ${k}`);
  }

  assert.ok(Array.isArray(spec.operations) && spec.operations.length > 0);
  const seenIds = new Set();
  const seenNames = new Set();
  const seenCli = new Set();

  for (const op of spec.operations) {
    for (const req of ['id', 'cli', 'mcp', 'policy', 'inputSchema', 'outputSchema']) {
      assert.ok(Object.hasOwn(op, req), `Operation missing "${req}": ${JSON.stringify(op)}`);
    }
    for (const k of Object.keys(op)) {
      assert.ok(
        ['id', 'cli', 'mcp', 'policy', 'inputSchema', 'outputSchema', 'compaction'].includes(k),
        `Unexpected operation key "${k}" in ${op.id}`,
      );
    }
    assert.ok(OP_ID_RE.test(op.id), `Invalid op.id: ${op.id}`);
    assert.ok(!seenIds.has(op.id), `Duplicate op.id: ${op.id}`);
    seenIds.add(op.id);

    assert.ok(Array.isArray(op.cli.path) && op.cli.path.length >= 1, `Invalid cli.path for ${op.id}`);
    for (const seg of op.cli.path) {
      assert.ok(CLI_SEG_RE.test(seg), `Invalid cli segment "${seg}" in ${op.id}`);
    }
    const cliKey = op.cli.path.join(' ');
    assert.ok(!seenCli.has(cliKey), `Duplicate cli.path "${cliKey}"`);
    seenCli.add(cliKey);

    assert.ok(TOOL_NAME_RE.test(op.mcp.name), `Invalid mcp.name: ${op.mcp.name}`);
    assert.ok(!seenNames.has(op.mcp.name), `Duplicate mcp.name: ${op.mcp.name}`);
    seenNames.add(op.mcp.name);
    assert.ok(typeof op.mcp.title === 'string' && op.mcp.title.length > 0);
    assert.ok(typeof op.mcp.description === 'string' && op.mcp.description.length > 0);

    assert.ok(VALID_ACCESS.has(op.policy.access), `Invalid policy.access "${op.policy.access}" in ${op.id}`);
    assert.equal(typeof op.inputSchema, 'object');
    assert.equal(typeof op.outputSchema, 'object');
  }

  assert.ok(Array.isArray(vendor.output) && vendor.output.includes('operations.spec.json'));
});

test('Layer 4: Golden tool-schema parity between live lib/mcp.mjs and operations.spec.json', async (t) => {
  const { repo, env } = makeTempEnv(t);
  const spec = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'));
  const liveFull = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { defaultCwd: repo, env });
  assert.ok(liveFull && 'result' in liveFull);
  const liveTools = liveFull.result.tools;

  assert.equal(liveTools.length, spec.operations.length, 'Tool count must match operations.spec.json');
  const specByName = new Map(spec.operations.map((op) => [op.mcp.name, op]));

  for (const tool of liveTools) {
    const op = specByName.get(tool.name);
    assert.ok(op, `Live tool "${tool.name}" missing from operations.spec.json`);
    assert.equal(tool.description, op.mcp.description, `Description drift for ${tool.name}`);
    if (tool.title) {
      assert.equal(tool.title, op.mcp.title, `Title drift for ${tool.name}`);
    }
    assert.deepEqual(tool.inputSchema, op.inputSchema, `inputSchema drift for ${tool.name}`);
  }

  // Verify read-only partition matches policy.access === 'read'
  const liveReadOnly = await handleRpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { defaultCwd: repo, env: { ...env, RULEBOOK_READ_ONLY: 'true' } },
  );
  assert.ok(liveReadOnly && 'result' in liveReadOnly);
  const expectedReadNames = spec.operations
    .filter((op) => op.policy.access === 'read')
    .map((op) => op.mcp.name)
    .sort();
  const actualReadNames = liveReadOnly.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(actualReadNames, expectedReadNames);
});

// ---------------------------------------------------------------------------
// Layer 2: Read-Only Guard Unit Verification
// ---------------------------------------------------------------------------

test('Layer 2: RULEBOOK_READ_ONLY guard gates tools/list, tools/call, and auto-bootstrap', async (t) => {
  assert.equal(isReadOnlyMode({}), false);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: '' }), false);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: 'false' }), false);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: '0' }), false);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: 'true' }), true);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: 'TRUE' }), true);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: '1' }), true);
  assert.equal(isReadOnlyMode({ RULEBOOK_READ_ONLY: 'yes' }), true);

  const { repo, env } = makeTempEnv(t);
  const roEnv = { ...env, RULEBOOK_READ_ONLY: 'true' };
  delete roEnv.RULEBOOK_NO_AUTO_BOOTSTRAP;

  // serveMcp in read-only mode must not auto-bootstrap .rules/ or global config
  const out = new PassThrough();
  let raw = '';
  out.setEncoding('utf8').on('data', (chunk) => {
    raw += chunk;
  });
  await serveMcp(
    Readable.from(['{"jsonrpc":"2.0","id":1,"method":"ping"}\n']),
    out,
    { defaultCwd: repo, env: roEnv },
  );
  assert.equal(JSON.parse(raw.trim()).id, 1);
  assert.equal(fs.existsSync(path.join(repo, '.rules')), false);

  // Write tool call is blocked with -32602
  const blocked = await handleRpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rules_init', arguments: {} } },
    { defaultCwd: repo, env: roEnv },
  );
  assert.ok(blocked && 'error' in blocked);
  assert.equal(blocked.error.code, -32602);
  assert.match(blocked.error.message, /read-only mode/i);

  // Read tool call succeeds
  const allowed = await handleRpc(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'docs_list', arguments: {} } },
    { defaultCwd: repo, env: roEnv },
  );
  assert.ok(allowed && 'result' in allowed);
  assert.equal(allowed.result.isError, false);
});

// ---------------------------------------------------------------------------
// Layer 3: Live Black-Box stdio JSON-RPC TCK + CLI <-> MCP Parity
// ---------------------------------------------------------------------------

test('Layer 3: Live stdio JSON-RPC TCK (initialize, tools/list, read-only gating, CLI <-> MCP parity)', (t) => {
  const { repo, env } = makeTempEnv(t);
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const spec = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'));

  // 1. Default mode stdio TCK
  const replies = runStdioRpc(
    process.execPath,
    [ENTRY_SCRIPT, 'mcp', '--no-hot-reload'],
    [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'docs_list', arguments: {} } },
      { id: 4, method: 'tools/call', params: { name: 'rules_status', arguments: {} } },
    ],
    { cwd: repo, env },
  );

  assert.equal(replies.length, 4);
  assert.equal(replies[0].result.protocolVersion, '2025-11-25');
  assert.equal(replies[0].result.serverInfo.name, 'rulebook');
  assert.equal(replies[0].result.serverInfo.version, pkg.version);
  assert.equal(replies[1].result.tools.length, spec.operations.length);

  assert.equal(replies[2].result.isError, false);
  const mcpDocs = JSON.parse(replies[2].result.content[0].text);
  assert.equal(mcpDocs.ok, true);
  assert.ok(Array.isArray(mcpDocs.docs) && mcpDocs.docs.length > 0);

  assert.equal(replies[3].result.isError, false);
  const mcpStatus = JSON.parse(replies[3].result.content[0].text);
  assert.equal(mcpStatus.ok, true);

  // CLI <-> MCP parity for docs_list and rules_status
  const cliDocsRun = spawnSync(process.execPath, [ENTRY_SCRIPT, 'docs', 'list'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(cliDocsRun.status, 0, cliDocsRun.stderr);
  const cliDocs = JSON.parse(cliDocsRun.stdout);
  assert.deepEqual(cliDocs, mcpDocs);

  const cliStatusRun = spawnSync(process.execPath, [ENTRY_SCRIPT, 'status'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(cliStatusRun.status, 0, cliStatusRun.stderr);
  const cliStatus = JSON.parse(cliStatusRun.stdout);
  assert.equal(cliStatus.ok, mcpStatus.ok);
  assert.equal(cliStatus.project.initialized, mcpStatus.project.initialized);
  assert.equal(cliStatus.global.initialized, mcpStatus.global.initialized);

  // 2. Read-only mode stdio TCK
  const roReplies = runStdioRpc(
    process.execPath,
    [ENTRY_SCRIPT, 'mcp', '--no-hot-reload'],
    [
      { id: 10, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { id: 11, method: 'tools/list' },
      { id: 12, method: 'tools/call', params: { name: 'docs_list', arguments: {} } },
      { id: 13, method: 'tools/call', params: { name: 'rules_init', arguments: {} } },
      {
        id: 14,
        method: 'tools/call',
        params: { name: 'rules_upsert', arguments: { name: 'x', mode: 'always', body: 'hi' } },
      },
    ],
    { cwd: repo, env: { ...env, RULEBOOK_READ_ONLY: 'true' } },
  );

  const expectedReadCount = spec.operations.filter((op) => op.policy.access === 'read').length;
  assert.equal(roReplies.length, 5);
  assert.equal(roReplies[1].result.tools.length, expectedReadCount);
  assert.ok(!roReplies[1].result.tools.some((tool) => tool.name === 'rules_init'));
  assert.equal(roReplies[2].result.isError, false);
  assert.equal(roReplies[3].error.code, -32602);
  assert.match(roReplies[3].error.message, /read-only mode/i);
  assert.equal(roReplies[4].error.code, -32602);
  assert.match(roReplies[4].error.message, /read-only mode/i);
});

// ---------------------------------------------------------------------------
// Layer 5: Real .mcp.json Launcher Smoke Test
// ---------------------------------------------------------------------------

test('Layer 5: Real .mcp.json launcher starts MCP server over stdio in default and read-only modes', (t) => {
  const { repo, env } = makeTempEnv(t);
  const mcpConfig = JSON.parse(fs.readFileSync(MCP_JSON_PATH, 'utf8'));
  const server = mcpConfig.mcpServers.rulebook;
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  assert.ok(Array.isArray(server.args) && server.args.length >= 2);
  assert.ok(server.env_vars.includes('RULEBOOK_READ_ONLY'));

  const resolvedArgs = server.args.map((arg) =>
    arg === '${CLAUDE_PLUGIN_ROOT}' ? REPO_ROOT : arg,
  );
  const launcherEnv = {
    ...env,
    RULEBOOK_NO_HOT_RELOAD: '1',
    RULEBOOK_PLUGIN_ROOT: REPO_ROOT,
  };

  // Default mode via .mcp.json launcher
  const replies = runStdioRpc(
    process.execPath,
    resolvedArgs,
    [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'docs_list', arguments: {} } },
    ],
    { cwd: repo, env: launcherEnv },
  );
  assert.equal(replies.length, 3);
  assert.equal(replies[0].result.serverInfo.name, 'rulebook');
  assert.ok(replies[1].result.tools.length > 0);
  assert.equal(replies[2].result.isError, false);

  // Read-only mode via .mcp.json launcher
  const roReplies = runStdioRpc(
    process.execPath,
    resolvedArgs,
    [
      { id: 4, method: 'tools/call', params: { name: 'rules_init', arguments: {} } },
      { id: 5, method: 'tools/call', params: { name: 'docs_list', arguments: {} } },
    ],
    { cwd: repo, env: { ...launcherEnv, RULEBOOK_READ_ONLY: 'true' } },
  );
  assert.equal(roReplies.length, 2);
  assert.equal(roReplies[0].error.code, -32602);
  assert.match(roReplies[0].error.message, /read-only mode/i);
  assert.equal(roReplies[1].result.isError, false);
});
