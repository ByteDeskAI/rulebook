import {saveProjectConfig} from '../lib/config.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { upsertPolicy } from '../lib/policy.mjs';
import {
  detectActiveHarnesses,
  explainHarnessDiscovery,
  registerPolicyGuardProvider,
} from '../lib/spi-port.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

test('Rulebook IoC consumer swaps seamlessly across static JSON, custom Bash exec, injected DI mock, and built-in fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-spi-swap-'));
  const home = path.join(tmp, 'home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, HARNESS_SPI_HOME: spiHome };

  try {
    // 1. No provider installed -> built-in fallback
    const fb = detectActiveHarnesses({ scope: 'global', env });
    assert.equal(fb.providerAvailable, false);
    assert.equal(fb.provider, 'builtin-marker-discovery');
    assert.deepEqual(fb.harnesses, ['claude']);

    // 2. Drop in a zero-code static JSON provider -> Rulebook uses it automatically!
    const provDir = path.join(spiHome, 'contracts', 'harness-discovery@1', 'providers');
    fs.mkdirSync(provDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(provDir, 'static-team.json'),
      JSON.stringify({
        spiVersion: '0.1',
        contract: 'harness-discovery@1',
        id: 'static-team',
        priority: 100,
        features: ['detect', 'resolve-homes'],
        transport: 'static',
        static: {
          detect: {
            detectedIds: ['claude', 'copilot'],
            harnesses: {
              claude: { configDir: '~/.claude', adapter: 'claude' },
              copilot: { configDir: '~/.copilot', adapter: 'copilot' },
            },
          },
        },
      }),
      { mode: 0o600 },
    );

    const st = detectActiveHarnesses({ scope: 'global', env });
    assert.equal(st.providerAvailable, true);
    assert.equal(st.provider, 'static-team');
    assert.equal(st.transport, 'static');
    assert.deepEqual(st.harnesses, ['claude', 'copilot']);

    // 3. Drop in a roll-your-own Bash exec provider with higher priority -> wins automatically!
    const bashScript = path.join(tmp, 'my-detect.sh');
    fs.writeFileSync(
      bashScript,
      `#!/usr/bin/env bash
cat >/dev/null
printf '{"spi":"0.1","id":"1","ok":true,"provider":"bash-custom","result":{"detectedIds":["codex","cursor"],"harnesses":{"codex":{"configDir":"%s/.codex","adapter":"codex"},"cursor":{"configDir":"%s/.cursor","adapter":"cursor"}}}}\n' "$HOME" "$HOME"
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(provDir, 'bash-custom.json'),
      JSON.stringify({
        spiVersion: '0.1',
        contract: 'harness-discovery@1',
        id: 'bash-custom',
        priority: 200,
        features: ['detect', 'resolve-homes'],
        transport: 'exec',
        exec: { command: '/bin/bash', args: [bashScript] },
      }),
      { mode: 0o600 },
    );

    const ex = detectActiveHarnesses({ scope: 'global', env });
    assert.equal(ex.provider, 'bash-custom');
    assert.equal(ex.transport, 'exec');
    assert.deepEqual(ex.harnesses, ['codex', 'cursor']);

    // 4. Env override pins back to static-team (or builtin!)
    const pinned = detectActiveHarnesses({
      scope: 'global',
      env: { ...env, HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1: 'static-team' },
    });
    assert.equal(pinned.provider, 'static-team');
    assert.equal(pinned.tier, 'env');

    // 5. Programmatic Constructor DI mock wins over everything!
    const mocked = detectActiveHarnesses({
      scope: 'global',
      env,
      provider: {
        id: 'unit-test-di-mock',
        features: ['detect'],
        invoke: () => ({ detectedIds: ['antigravity', 'windsurf'], harnesses: {} }),
      },
    });
    assert.equal(mocked.provider, 'unit-test-di-mock');
    assert.equal(mocked.tier, 'injected');
    assert.deepEqual(mocked.harnesses, ['antigravity', 'windsurf']);

    const exp = explainHarnessDiscovery({ env });
    assert.equal(exp.winner.id, 'bash-custom');
    assert.equal(exp.candidates.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rulebook policy-guard@1 SPI exec provider evaluates commands, networks, and UNSUPPORTED_OP cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-spi-guard-'));
  saveProjectConfig(tmp,{initialized:true});
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  const env = { ...process.env, HOME: tmp, RULEBOOK_HOME: rbHome, HARNESS_SPI_HOME: spiHome };

  try {
    upsertPolicy({
      scope: 'global',
      id: 'safety',
      description: 'Block git push --force',
      rules: [
        {
          kind: 'command',
          pattern: ['git', 'push', ['--force', '-f']],
          decision: 'forbidden',
          justification: 'Never force push.',
        },
        {
          kind: 'network',
          host: 'evil.example',
          decision: 'deny',
          justification: 'Blocked domain.',
        },
      ],
      env,
    });

    const reg = registerPolicyGuardProvider({ env });
    assert.equal(reg.ok, true);

    const guardScript = path.join(ROOT, 'scripts', 'spi-policy-guard.mjs');
    const call = (op, params = {}) => {
      const r = spawnSync(process.execPath, [guardScript], {
        env,
        input: `${JSON.stringify({ spi: '0.1', id: 'g1', contract: 'policy-guard@1', op, params })}\n`,
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.trim());
    };

    const allow = call('evaluate-command', { command: 'git status', cwd: tmp, harness: 'claude' });
    assert.equal(allow.ok, true);
    assert.equal(allow.result.decision, 'allow');

    const deny = call('evaluate-command', { command: 'echo ok && git push --force origin main', cwd: tmp, harness: 'claude' });
    assert.equal(deny.ok, true);
    assert.equal(deny.result.decision, 'deny');

    const netDeny = call('evaluate-network', { url: 'https://evil.example/exfil', harness: 'claude' });
    assert.equal(netDeny.ok, true);
    assert.equal(netDeny.result.decision, 'deny');

    const fwAllow = call('evaluate-file-write', { path: path.join(tmp, 'README.md'), harness: 'claude' });
    assert.equal(fwAllow.ok, true);
    assert.equal(fwAllow.result.decision, 'allow');

    const fwDeny = call('evaluate-file-write', { path: path.join(tmp, '.ssh', 'id_ed25519'), harness: 'claude' });
    assert.equal(fwDeny.ok, true);
    assert.equal(fwDeny.result.decision, 'deny');

    fs.mkdirSync(path.join(tmp, '.rules'), { recursive: true });
    const fwAsk = call('evaluate-file-write', { path: path.join(tmp, 'AGENTS.md'), cwd: tmp, harness: 'claude' });
    assert.equal(fwAsk.ok, true);
    assert.equal(fwAsk.result.decision, 'ask');

    const unk = call('__unknown__');
    assert.equal(unk.ok, false);
    assert.equal(unk.error.code, 'UNSUPPORTED_OP');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
