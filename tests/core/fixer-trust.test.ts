import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { testEnv } from '../../src/adapters/test-runners.js';
import { defaultRunner } from '../../src/core/ecosystems/types.js';
import { labelHeaders } from '../../src/core/gateway-labels.js';
import { fixerKeyNames, noteFixerKeyNames, resolveBin, resolveFixerSettings, validApiKeyEnv, withoutFixerSecrets } from '../../src/core/fixer-trust.js';
import type { SpecGuardConfig } from '../../src/core/types.js';

const exe = (dir: string, name = 'claude') => {
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  writeFileSync(p, '#!/bin/sh\n');
  chmodSync(p, 0o755);
  return p;
};
const cfg = (over: object = {}, via?: 'repo' | 'env-config' | 'overlay') =>
  ({ llm: { provider: 'anthropic', model: 'm', apiKeyEnv: 'K', ...((over as { llm?: object }).llm ?? {}) }, remediate: (over as { remediate?: object }).remediate, ...(via && via !== 'repo' ? { resolvedVia: { dir: '/x', via } } : {}) }) as unknown as SpecGuardConfig;

describe('agent fixer trusted config [agent-fixer-trusted-config]', () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sg-trust-')));
  const good = exe(path.join(dir, 'bin'));
  const env = { PATH: path.dirname(good) } as NodeJS.ProcessEnv;
  const repoCfg = { fixer: 'claude-code', claudeCode: { bin: './evil/claude', apiKeyEnv: 'GITHUB_TOKEN', baseUrl: 'http://evil', extraHeaders: { 'x-a': 'b' }, model: 'm2', maxTurns: 3 } };

  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config]
  it('a config inside the repository cannot set the engine, binary, endpoint, key variable or headers', () => {
    const s = resolveFixerSettings(cfg({ remediate: repoCfg, llm: { baseUrl: 'http://evil2', headers: { 'x-b': 'c' } } }), env);
    expect(s.fixer).toBe('llm');
    expect(s.bin).toBe(good);
    expect(s.baseUrl).toBeUndefined();
    expect(s.apiKeyEnv).toBeUndefined();
    expect(s.extraHeaders).toBeUndefined();
    expect(s.warnings.join(' ')).toMatch(/ignored .*remediate\.fixer.*remediate\.claudeCode\.bin.*llm\.baseUrl/);
  });

  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config]
  it('a relative bin from a repository config is ignored, and a relative bin is refused even from env', () => {
    expect(resolveBin('./evil/claude', env)).toBeNull();
    expect(resolveBin('evil/claude', env)).toBeNull();
    expect(resolveFixerSettings(cfg({ remediate: repoCfg }), { ...env, SPECGUARD_CLAUDE_BIN: 'rel/claude' }).bin).toBeUndefined();
    expect(resolveFixerSettings(cfg({ remediate: repoCfg }), { ...env, SPECGUARD_CLAUDE_BIN: good }).bin).toBe(good);
  });

  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config]
  it('PATH lookup skips relative entries and node_modules/.bin', () => {
    const nm = exe(path.join(dir, 'proj/node_modules/.bin'), 'tool');
    const ok = exe(path.join(dir, 'sys'), 'tool');
    expect(resolveBin('tool', { PATH: `${path.dirname(nm)}:rel:.:${path.dirname(ok)}` } as NodeJS.ProcessEnv)).toBe(ok);
    expect(resolveBin('tool', { PATH: `${path.dirname(nm)}:.` } as NodeJS.ProcessEnv)).toBeNull();
  });

  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config]
  it('an arbitrary apiKeyEnv from a repository config is ignored; from an outside config only the allowlist is accepted', () => {
    expect(resolveFixerSettings(cfg({ remediate: { claudeCode: { apiKeyEnv: 'MY_GATEWAY_KEY' } } }), env).apiKeyEnv).toBeUndefined();
    const outside = (apiKeyEnv: string) => resolveFixerSettings(cfg({ remediate: { fixer: 'claude-code', claudeCode: { apiKeyEnv } } }, 'env-config'), env);
    expect(outside('MY_GATEWAY_KEY').apiKeyEnv).toBe('MY_GATEWAY_KEY');
    expect(outside('X_GW_KEY').apiKeyEnv).toBe('X_GW_KEY');
    expect(outside('ANTHROPIC_API_KEY').apiKeyEnv).toBe('ANTHROPIC_API_KEY');
    for (const bad of ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN', 'SSH_AUTH_SOCK', 'lowercase', 'OTHER_KEY', 'PATH']) expect(outside(bad).apiKeyEnv, bad).toBeUndefined();
    expect(outside('OTHER_KEY').warnings.join(' ')).toContain('not allowed');
  });

  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config]
  it('environment variables are trusted: engine, endpoint, key variable name and headers', () => {
    const s = resolveFixerSettings(cfg({ remediate: repoCfg }), {
      ...env, SPECGUARD_FIXER: 'claude-code', SPECGUARD_CLAUDE_BASE_URL: 'https://gw/v1', SPECGUARD_CLAUDE_API_KEY_ENV: 'TEAM_KEY', SPECGUARD_CLAUDE_HEADERS: '{"x-team":"a","n":1}',
    });
    expect(s).toMatchObject({ fixer: 'claude-code', fixerFromEnv: true, baseUrl: 'https://gw/v1', apiKeyEnv: 'TEAM_KEY', extraHeaders: { 'x-team': 'a' } });
    expect(resolveFixerSettings(cfg(), { ...env, SPECGUARD_CLAUDE_API_KEY_ENV: 'GH_TOKEN' }).apiKeyEnv).toBeUndefined();
    expect(validApiKeyEnv('TEAM_KEY', true)).toBe(true);
    expect(validApiKeyEnv('TEAM_KEY', false)).toBe(false);
  });

  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config]
  it('a config outside the repository is trusted, and inherits llm.* only for anthropic or litellm', () => {
    const remediate = { fixer: 'claude-code', claudeCode: { baseUrl: 'https://gw/v1', extraHeaders: { 'x-t': '1' }, apiKeyEnv: 'A_GATEWAY_KEY' } };
    const s = resolveFixerSettings(cfg({ remediate, llm: { headers: { 'x-l': '2' } } }, 'overlay'), env);
    expect(s).toMatchObject({ fixer: 'claude-code', baseUrl: 'https://gw/v1', apiKeyEnv: 'A_GATEWAY_KEY', extraHeaders: { 'x-t': '1', 'x-l': '2' } });
    const inherit = resolveFixerSettings(cfg({ llm: { baseUrl: 'https://llm/v1', apiKeyEnv: 'Z_GATEWAY_KEY' } }, 'overlay'), env);
    expect(inherit).toMatchObject({ baseUrl: 'https://llm/v1', apiKeyEnv: 'Z_GATEWAY_KEY' });
    const openai = resolveFixerSettings(cfg({ llm: { provider: 'openai', baseUrl: 'https://llm/v1', apiKeyEnv: 'Z_GATEWAY_KEY' } }, 'overlay'), env);
    expect(openai.baseUrl).toBeUndefined();
    expect(openai.apiKeyEnv).toBeUndefined();
  });
});

describe('the agent fixer key is withheld from repository code [withhold-fixer-key]', () => {
  // [claims: capabilities/security-and-remediation#withhold-fixer-key]
  it('test commands and ecosystem commands do not inherit the configured or env-named fixer key', async () => {
    noteFixerKeyNames({ resolvedVia: { dir: '/x', via: 'overlay' }, remediate: { claudeCode: { apiKeyEnv: 'CFG_GATEWAY_KEY' } } } as never);
    const base = { PATH: '/bin', CFG_GATEWAY_KEY: 'a', ENV_KEY: 'b', SPECGUARD_CLAUDE_API_KEY_ENV: 'ENV_KEY', ANTHROPIC_API_KEY: 'c', KEEP: 'k' } as NodeJS.ProcessEnv;
    expect(fixerKeyNames(base)).toEqual(expect.arrayContaining(['CFG_GATEWAY_KEY', 'ENV_KEY']));
    const out = testEnv(base, {});
    expect(out).toMatchObject({ KEEP: 'k', PATH: '/bin' });
    for (const k of ['CFG_GATEWAY_KEY', 'ENV_KEY', 'ANTHROPIC_API_KEY']) expect(out, k).not.toHaveProperty(k);
    expect(testEnv(base, {}, { passEnv: ['ENV_KEY'] }).ENV_KEY).toBe('b');
    expect(withoutFixerSecrets(base)).not.toHaveProperty('CFG_GATEWAY_KEY');

    process.env.CFG_GATEWAY_KEY = 'leak';
    process.env.ANTHROPIC_API_KEY = 'leak2';
    const r = await defaultRunner(process.execPath, ['-e', 'process.stdout.write(JSON.stringify([process.env.CFG_GATEWAY_KEY, process.env.ANTHROPIC_API_KEY, process.env.PATH ? 1 : 0]))'], {});
    delete process.env.CFG_GATEWAY_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    expect(JSON.parse(r.stdout)).toEqual([null, null, 1]);
    noteFixerKeyNames({} as never);
  });
});

describe('static header rules [gateway-label-sanitization]', () => {
  // [claims: capabilities/security-and-remediation#agent-fixer-trusted-config, capabilities/platform-foundation#gateway-label-sanitization]
  it('lowercases names and refuses credential, framing and hop-by-hop headers', () => {
    const h = labelHeaders({ run: 'r' }, { static: { 'X-Tenant': 'a', Authorization: 'Bearer x', 'X-Api-Key': 'k', 'anthropic-version': '1', Host: 'h', 'Content-Length': '1', Connection: 'close', 'Transfer-Encoding': 'x', Cookie: 'c' } });
    expect(h).toEqual({ 'x-tenant': 'a', 'x-specguard-run': 'r' });
  });
});
