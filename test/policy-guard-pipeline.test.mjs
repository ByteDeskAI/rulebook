import {saveProjectConfig} from '../lib/config.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveHarnessHomes } from '../lib/config.mjs';
import { upsertPolicy } from '../lib/policy.mjs';
import {
  evaluatePolicyGuardPipeline,
  explainPolicyGuardPipeline,
  registerPolicyGuardProvider,
} from '../lib/spi-port.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK_SCRIPT = path.join(ROOT, 'scripts', 'hook.mjs');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecGuardProvider(spiHome, { id, priority = 100, contractVersion = '1.0.0', features = ['evaluate-command', 'evaluate-network'], timeoutMs = 2500, scriptPath, scriptBody }) {
  fs.writeFileSync(scriptPath, scriptBody, { mode: 0o755 });
  const provDir = path.join(spiHome, 'contracts', 'policy-guard@1', 'providers');
  fs.mkdirSync(provDir, { recursive: true, mode: 0o700 });
  const descPath = path.join(provDir, `${id}.json`);
  fs.writeFileSync(
    descPath,
    JSON.stringify({
      spiVersion: '0.2',
      contract: 'policy-guard@1',
      contractVersion,
      id,
      priority,
      features,
      transport: 'exec',
      exec: {
        command: process.execPath,
        args: [scriptPath],
        timeoutMs,
      },
    }),
    { mode: 0o600 },
  );
  return descPath;
}

function writeBindings(spiHome, contracts) {
  fs.mkdirSync(spiHome, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(spiHome, 'bindings.json'),
    JSON.stringify({ spiVersion: '0.2', contracts }, null, 2),
    { mode: 0o600 },
  );
}

test('policy-guard@1 pipeline falls back cleanly to local rulebook evaluation with zero external providers installed', () => {
  const tmp = makeTmpDir('rb-pg-zero-');
  saveProjectConfig(tmp,{initialized:true});
  const home = path.join(tmp, 'home');
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, RULEBOOK_HOME: rbHome, HARNESS_SPI_HOME: spiHome };

  try {
    upsertPolicy({
      scope: 'global',
      id: 'local-guard',
      description: 'Block rm -rf / and metadata SSRF',
      rules: [
        {
          kind: 'command',
          pattern: ['rm', '-rf', '/'],
          decision: 'deny',
          justification: 'Root deletion blocked',
        },
        {
          kind: 'network',
          host: '169.254.169.254',
          decision: 'deny',
          justification: 'Metadata SSRF blocked',
        },
      ],
      env,
    });

    const allowRes = evaluatePolicyGuardPipeline({
      op: 'evaluate-command',
      params: { command: 'git status', cwd: tmp, harness: 'claude' },
      env,
    });
    assert.equal(allowRes.verdict.decision, 'allow');
    assert.equal(allowRes.stages.length, 1);
    assert.equal(allowRes.stages[0].provider, 'rulebook-execpolicy');

    const denyRes = evaluatePolicyGuardPipeline({
      op: 'evaluate-command',
      params: { command: 'rm -rf /', cwd: tmp, harness: 'claude' },
      env,
    });
    assert.equal(denyRes.verdict.decision, 'deny');
    assert.equal(denyRes.verdict.provider, 'rulebook-execpolicy');
    assert.equal(denyRes.shortCircuited, true);

    const netDeny = evaluatePolicyGuardPipeline({
      op: 'evaluate-network',
      params: { url: 'http://169.254.169.254/latest/meta-data', harness: 'claude' },
      env,
    });
    assert.equal(netDeny.verdict.decision, 'deny');

    // Also verify PreToolUse hook executes cleanly with zero external providers
    const hookAllow = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'git status' } }),
      encoding: 'utf8',
    });
    assert.equal(hookAllow.status, 0);
    assert.equal(hookAllow.stdout.trim(), '');

    const hookDeny = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }),
      encoding: 'utf8',
    });
    assert.equal(hookDeny.status, 0);
    assert.equal(JSON.parse(hookDeny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('policy-guard@1 pipeline honors bindings.json order, disabled list, SemVer ^1.0.0, fail-fast-deny, and preserves local policy alongside external providers', () => {
  const tmp = makeTmpDir('rb-pg-chain-');
  saveProjectConfig(tmp,{initialized:true});
  const home = path.join(tmp, 'home');
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, RULEBOOK_HOME: rbHome, HARNESS_SPI_HOME: spiHome };

  try {
    const traceFile = path.join(tmp, 'stage-trace.log');
    const guardJs = (id, decision, reason = null) => `
import fs from 'node:fs';
const req = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(traceFile)}, ${JSON.stringify(id)} + '\\n');
process.stdout.write(JSON.stringify({
  spi: '0.2',
  id: req.id,
  ok: true,
  provider: ${JSON.stringify(id)},
  result: { decision: ${JSON.stringify(decision)}, reason: ${JSON.stringify(reason)}, ruleId: ${JSON.stringify(id + '-rule')} }
}) + '\\n');
`;

    writeExecGuardProvider(spiHome, {
      id: 'guard-alpha',
      priority: 300,
      scriptPath: path.join(tmp, 'guard-alpha.mjs'),
      scriptBody: guardJs('guard-alpha', 'allow'),
    });
    writeExecGuardProvider(spiHome, {
      id: 'guard-beta',
      priority: 200,
      scriptPath: path.join(tmp, 'guard-beta.mjs'),
      scriptBody: guardJs('guard-beta', 'deny', 'Blocked by beta'),
    });
    writeExecGuardProvider(spiHome, {
      id: 'guard-gamma',
      priority: 100,
      scriptPath: path.join(tmp, 'guard-gamma.mjs'),
      scriptBody: guardJs('guard-gamma', 'ask', 'Needs approval'),
    });
    // Incompatible major version 2.0.0 must be skipped as invalid-contract-version
    writeExecGuardProvider(spiHome, {
      id: 'guard-v2-incompatible',
      priority: 999,
      contractVersion: '2.0.0',
      scriptPath: path.join(tmp, 'guard-v2.mjs'),
      scriptBody: guardJs('guard-v2-incompatible', 'deny', 'Should never run'),
    });
    // Out-of-range minor version 1.0.0 when contractRange requires ^1.1.0 must be skipped as version-mismatch
    writeExecGuardProvider(spiHome, {
      id: 'guard-old-minor',
      priority: 998,
      contractVersion: '1.0.0',
      scriptPath: path.join(tmp, 'guard-old-minor.mjs'),
      scriptBody: guardJs('guard-old-minor', 'deny', 'Should never run'),
    });

    // Pin order [guard-gamma, guard-beta], disable guard-alpha, and enforce ^1.1.0 for minor check
    writeBindings(spiHome, {
      'policy-guard@1': {
        mode: 'pipeline',
        order: ['guard-gamma', 'guard-beta'],
        disabled: ['guard-alpha'],
      },
    });

    const expRange = explainPolicyGuardPipeline({ env, contractRange: '^1.1.0' });
    assert.ok(expRange.candidates.some((c) => c.id === 'guard-v2-incompatible' && c.reason === 'invalid-contract-version'));
    assert.ok(expRange.candidates.some((c) => c.id === 'guard-old-minor' && c.reason === 'version-mismatch'));

    // Disable guard-old-minor for the main ^1.0.0 run so we test order + fail-fast-deny cleanly
    writeBindings(spiHome, {
      'policy-guard@1': {
        mode: 'pipeline',
        order: ['guard-gamma', 'guard-beta'],
        disabled: ['guard-alpha', 'guard-old-minor'],
      },
    });

    const exp = explainPolicyGuardPipeline({ env });
    assert.deepEqual(
      exp.stages.map((s) => s.id),
      ['guard-gamma', 'guard-beta', 'rulebook-execpolicy'],
    );
    assert.ok(exp.candidates.some((c) => c.id === 'guard-alpha' && c.reason === 'disabled-by-binding'));
    assert.ok(exp.candidates.some((c) => c.id === 'guard-v2-incompatible' && c.reason === 'invalid-contract-version'));

    // Run pipeline: guard-gamma returns ask, guard-beta returns deny -> fail-fast-deny short-circuits before rulebook-execpolicy
    const res = evaluatePolicyGuardPipeline({
      op: 'evaluate-command',
      params: { command: 'echo hello', cwd: tmp, harness: 'claude' },
      env,
    });
    assert.equal(res.verdict.decision, 'deny');
    assert.equal(res.verdict.provider, 'guard-beta');
    assert.equal(res.shortCircuited, true);
    assert.deepEqual(
      fs.readFileSync(traceFile, 'utf8').trim().split('\n'),
      ['guard-gamma', 'guard-beta'],
    );

    // Disable guard-beta too, and add a local rulebook policy -> guard-gamma (ask) runs, then local rulebook denies!
    fs.unlinkSync(traceFile);
    writeBindings(spiHome, {
      'policy-guard@1': {
        mode: 'pipeline',
        order: ['guard-gamma'],
        disabled: ['guard-alpha', 'guard-beta', 'guard-old-minor'],
      },
    });
    upsertPolicy({
      scope: 'global',
      id: 'local-deny-push',
      description: 'Block git push --force',
      rules: [{ kind: 'command', pattern: ['git', 'push', '--force'], decision: 'deny', justification: 'No force push' }],
      env,
    });

    const hookCombo = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } }),
      encoding: 'utf8',
    });
    assert.equal(hookCombo.status, 0);
    const parsedCombo = JSON.parse(hookCombo.stdout);
    assert.equal(parsedCombo.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(parsedCombo.hookSpecificOutput.permissionDecisionReason.includes('No force push'));
    assert.deepEqual(fs.readFileSync(traceFile, 'utf8').trim().split('\n'), ['guard-gamma']);

    // Benign command escalates to 'ask' from guard-gamma when local rulebook allows
    const hookAsk = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'git status' } }),
      encoding: 'utf8',
    });
    assert.equal(hookAsk.status, 0);
    assert.equal(JSON.parse(hookAsk.stdout).hookSpecificOutput.permissionDecision, 'ask');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PreToolUse enforces fail-closed deny on crashing, malformed-JSON, timing-out providers and invalid hook input while session-start/post-tool stay fail-open', () => {
  const tmp = makeTmpDir('rb-pg-failclosed-');
  saveProjectConfig(tmp,{initialized:true});
  const home = path.join(tmp, 'home');
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, RULEBOOK_HOME: rbHome, HARNESS_SPI_HOME: spiHome };

  try {
    // Register rulebook-execpolicy too so we also verify full registered-provider flow
    registerPolicyGuardProvider({ env });

    // 1. Crashing provider (non-zero exit)
    writeExecGuardProvider(spiHome, {
      id: 'crash-guard',
      priority: 500,
      scriptPath: path.join(tmp, 'crash-guard.mjs'),
      scriptBody: `process.stderr.write('boom\\n'); process.exit(2);\n`,
    });

    const crashClaude = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'ls' } }),
      encoding: 'utf8',
    });
    assert.equal(crashClaude.status, 0);
    const crashClaudeOut = JSON.parse(crashClaude.stdout);
    assert.equal(crashClaudeOut.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(crashClaudeOut.hookSpecificOutput.permissionDecisionReason, /fail[- ]closed/i);

    const crashAgy = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'antigravity'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'run_command', tool_input: { CommandLine: 'ls' } }),
      encoding: 'utf8',
    });
    assert.equal(crashAgy.status, 0);
    assert.equal(JSON.parse(crashAgy.stdout).decision, 'deny');

    // 2. Malformed JSON provider
    writeBindings(spiHome, { 'policy-guard@1': { disabled: ['crash-guard'] } });
    writeExecGuardProvider(spiHome, {
      id: 'badjson-guard',
      priority: 500,
      scriptPath: path.join(tmp, 'badjson-guard.mjs'),
      scriptBody: `process.stdout.write('{not valid json');\n`,
    });

    const badJsonRes = evaluatePolicyGuardPipeline({
      op: 'evaluate-command',
      params: { command: 'ls', cwd: tmp },
      env,
    });
    assert.equal(badJsonRes.verdict.decision, 'deny');
    assert.equal(badJsonRes.verdict.failClosed, true);
    assert.equal(badJsonRes.verdict.provider, 'badjson-guard');

    // 3. Timing-out provider
    writeBindings(spiHome, { 'policy-guard@1': { disabled: ['crash-guard', 'badjson-guard'] } });
    writeExecGuardProvider(spiHome, {
      id: 'slow-guard',
      priority: 500,
      timeoutMs: 100,
      scriptPath: path.join(tmp, 'slow-guard.mjs'),
      scriptBody: `setTimeout(() => { process.stdout.write('{"ok":true,"result":{"decision":"allow"}}\\n'); }, 2000);\n`,
    });

    const timeoutHook = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'ls' } }),
      encoding: 'utf8',
    });
    assert.equal(timeoutHook.status, 0);
    assert.equal(JSON.parse(timeoutHook.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // 4. Malformed hook stdin JSON -> pre-tool fails closed, while session-start & post-tool fail open!
    const badStdinPre = spawnSync(process.execPath, [HOOK_SCRIPT, 'pre-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: '{corrupted-stdin',
      encoding: 'utf8',
    });
    assert.equal(badStdinPre.status, 0);
    assert.equal(JSON.parse(badStdinPre.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const badStdinPost = spawnSync(process.execPath, [HOOK_SCRIPT, 'post-tool', '--harness', 'claude'], {
      cwd: tmp,
      env,
      input: '{corrupted-stdin',
      encoding: 'utf8',
    });
    assert.equal(badStdinPost.status, 0);
    assert.equal(badStdinPost.stdout.trim(), '');

    const badStdinStart = spawnSync(process.execPath, [HOOK_SCRIPT, 'session-start', '--harness', 'claude'], {
      cwd: tmp,
      env: { ...env, RULEBOOK_NO_AUTO_BOOTSTRAP: '1' },
      input: '{corrupted-stdin',
      encoding: 'utf8',
    });
    assert.equal(badStdinStart.status, 0);
    assert.equal(badStdinStart.stdout.trim(), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveHarnessHomes delegates cleanly to lib/spi-port.mjs without circular import issues', () => {
  const tmp = makeTmpDir('rb-homes-spi-');
  const home = path.join(tmp, 'home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, HARNESS_SPI_HOME: spiHome };

  try {
    // 1. Built-in fallback defaults
    const fallbackHomes = resolveHarnessHomes(env);
    assert.equal(fallbackHomes.claude, path.join(home, '.claude'));
    assert.equal(fallbackHomes.antigravity, path.join(home, '.gemini', 'config'));

    // 2. SPI static provider overrides resolved homes via lib/spi-port.mjs
    const customClaude = path.join(tmp, 'custom-claude');
    const provDir = path.join(spiHome, 'contracts', 'harness-discovery@1', 'providers');
    fs.mkdirSync(provDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(provDir, 'custom-homes.json'),
      JSON.stringify({
        spiVersion: '0.2',
        contract: 'harness-discovery@1',
        contractVersion: '1.0.0',
        id: 'custom-homes',
        priority: 200,
        features: ['detect', 'resolve-homes'],
        transport: 'static',
        static: {
          'resolve-homes': {
            homes: { claude: customClaude },
          },
        },
      }),
      { mode: 0o600 },
    );

    const spiHomes = resolveHarnessHomes(env);
    assert.equal(spiHomes.claude, customClaude);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
