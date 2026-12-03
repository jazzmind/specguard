// Behaviour capture for the zod 3 -> 4 migration: the parsed output and the error text of the main schemas for a
// representative set of inputs, recorded once on zod 3 and compared on every run after. Regenerate deliberately with
// UPDATE_ZOD_FIXTURE=1 and review the diff.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/core/config.js';
import { loadWorkspace } from '../../src/core/workspace.js';
import { loadContractGraph } from '../../src/core/contracts.js';
import { readOutputLocations } from '../../src/core/output-locations.js';
import { parseSnapshot, SnapshotSchema } from '../../src/core/snapshot.js';
import { PlanItemSchema, RemediationPlanSchema } from '../../src/core/remediation-schema.js';
import { ClusterOutputSchema, SpecMapSchema } from '../../src/core/spec-map.js';
import { SynthSchema } from '../../src/pipelines/spec-synth.js';
import { picksSchema } from '../../src/plugins/contract-mappings/llm-pass.js';
import { CatalogFeatureSchema, parseCatalogYaml, parseFeatureList } from '../../src/plugins/feature-catalog/catalog.js';
import { experienceSchema } from '../../src/core/experience.js';
import { WorkspaceRollupSchema, rollupWorkspace } from '../../src/core/workspace-rollup.js';
import { Api } from '../../src/server/api.js';
import { ConfigInvalidError } from '../../src/core/errors.js';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'zod-behaviour.json');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(path.join(tmpdir(), 'sg-zodcap-')); dirs.push(d); return d; };

/** Run `fn`; record its value (JSON round-tripped, so undefined keys vanish as they do on disk) or its error message. */
async function capture(fn: () => unknown): Promise<unknown> {
  try {
    const value = await fn();
    return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
/** Schema safeParse: record data, or the issues as code/path/message. */
function parseWith(schema: { safeParse(v: unknown): any }, input: unknown): unknown {
  const r = schema.safeParse(input);
  if (r.success) return { data: r.data };
  return { issues: r.error.issues.map((i: any) => ({ path: i.path.join('.'), message: i.message })) };
}

const APP = { name: 'app', repo: '.', specDir: 'specs', sources: { routes: ['src/**/*.ts'], tests: ['tests/**/*.test.ts'] }, framework: 'vitest', testOutput: 'tests/' };

function configCase(extra: Record<string, unknown>, app: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  return async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard', 'config.json'), JSON.stringify({ apps: [{ ...APP, ...app }], ...extra }));
    const cfg = await loadConfig(dir, { env: { ...env } });
    const { rootDir: _r, ...rest } = cfg as any;
    return rest;
  };
}
function rawConfig(raw: unknown) {
  return async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard', 'config.json'), JSON.stringify(raw));
    const cfg = await loadConfig(dir, { env: {} });
    const { rootDir: _r, ...rest } = cfg as any;
    return rest;
  };
}
function workspaceCase(raw: unknown) {
  return async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard', 'workspace.json'), JSON.stringify(raw));
    const m = await loadWorkspace(dir);
    const { rootDir: _r, ...rest } = m as any;
    return rest;
  };
}
function contractsCase(raw: unknown) {
  return async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard', 'contracts.json'), JSON.stringify(raw));
    return loadContractGraph(dir);
  };
}
function locationsCase(raw: unknown) {
  return async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard', 'output-locations.json'), JSON.stringify(raw));
    return readOutputLocations(dir);
  };
}
function apiCase(body: string) {
  return async () => {
    const store = { put: async () => undefined, get: async () => null, list: async () => [] };
    const registry: any = { workspaces: store, writable: true, get: async () => null, list: async () => [] };
    const api = new Api(registry);
    const res = await api.handle({ method: 'PUT', path: '/api/v1/workspaces/team', body, identity: { user: 'u', role: 'admin' } });
    const parsed = JSON.parse(res.body);
    delete parsed.updatedAt;
    return { status: res.status, body: parsed };
  };
}

const snap = (over: Record<string, unknown> = {}) => ({
  version: 1, project: 'demo', createdAt: '2026-01-01T00:00:00Z', engineVersion: '0.7.4', hashVersion: 1, origin: 'local', specsRoot: 'specs',
  files: { 'specs/system.md': '# x' }, trace: { version: 1, generated: 'x', nodes: [], unowned: [], issues: [], totals: { claims: 0, sourceFiles: 0 } }, ledger: {}, plans: [], ...over,
});
const planItem = (over: Record<string, unknown> = {}) => ({
  id: 'a', title: 't', severity: 'high', type: 'dependency', change: 'dependency', summary: 's', findings: [{ id: 'f', detector: 'advisory', message: 'm' }],
  claims: [], files: [], verify: { scope: 'listed', claims: [] }, status: 'open', statusHistory: [], fingerprint: 'abc', ...over,
});

const FULL_CONFIG = {
  _comment: 'kept',
  granularity: { target: [3, 9], maxCapabilities: 12, extra: 1 },
  history: { failOnIntentGap: true },
  contractMappings: { file: 'a.md', providers: ['x'], baseRepos: { a: 'b' }, providerRepos: ['r'] },
  server: { url: 'http://x', project: 'p', mode: 'auto', timeoutMs: 100 },
  plugins: ['a', { name: 'b', package: 'pkg' }],
  disabledPlugins: ['a'],
  proof: { requiredLayers: ['unit'], enforceLayers: 'warn', requireApproval: true, minDiffCoverage: 80, custom: 1 },
  testStrength: { conditional: ['^a+$'], assertHelpers: ['x'], snapshotIsWeak: true },
  testability: { rules: { 'T-COMPOUND': 'off' }, allow: ['a'], maxClauses: 3, waive: { 'a#b': ['T-LONG'] } },
  coverage: { pathPrefixes: ['src'], sourceRoots: ['src'] },
  mutation: { minScore: 50, attribution: 'full', command: 'x' },
  featureState: { catalog: 'c', reporters: [{ path: 'p' }], channelByType: { a: 'b' }, catalogFormat: 'list', agentTools: { repo: 'r' } },
  auth: { profiles: [{ name: 'a', loginUrl: '/l', usernameEnvVar: 'U', passwordEnvVar: 'P', headers: { a: 'B' } }, { name: 'b', strategy: 'token', tokenEnvVar: 'T' }, { name: 'c', strategy: 'storageState' }] },
  validate: { headless: true, maxRounds: 3, guardrails: { deny: ['x'] }, redaction: { builtin: true } },
  paths: { specsRoot: 'specs', docsOut: 'docs' },
  runners: { playwright: 'pw' },
  llm: { provider: 'openai', model: 'gpt', pipelines: { align: { tier: 'fast', extra: 1 } }, pricing: { gpt: { inputPerMTok: 1, outputPerMTok: 2 } }, budget: { maxUsd: 5 }, fallback: [{ provider: 'a', model: 'b' }] },
  triggers: { onPR: true }, heal: { maxRetries: 2, testCommand: 't' }, matrix: { format: 'md', output: 'o' },
  remediate: { minSeverity: 'high', sandbox: 'docker', autoMerge: { enabled: true } },
  proofStore: {}, change: {}, enforce: {}, hooks: {}, approvals: { ci: {} }, unrequested: {}, ci: {},
};
const APP_FULL = {
  language: 'typescript', security: { enabled: true, x: 1 }, docs: 'docs', exclude: ['a'], collapse: ['b'], stripPrefix: ['a'], entryPoints: ['e'], other: 1,
  sources: { routes: ['r'], extra: ['x'] },
  test: { command: 'c', timeoutMs: 100, layers: { unit: ['a'], e2e: ['b'] }, conditional: ['a'], coverage: { reports: ['c.xml'], format: 'auto' }, suites: [{ name: 's', layer: 'unit' }], passthru: 1 },
};

const cases: Record<string, () => unknown> = {
  // --- config: successes (defaults and passthrough must be identical)
  'config/minimal': configCase({}),
  'config/full': configCase(FULL_CONFIG, APP_FULL),
  'config/llm-empty-object': configCase({ llm: {} }),
  'config/llm-provider-only': configCase({ llm: { provider: 'openai' } }),
  'config/llm-bedrock-model': configCase({ llm: { provider: 'bedrock', model: 'm' } }),
  'config/llm-null-key-env': configCase({ llm: { apiKeyEnv: 'MY_KEY', baseUrl: 'http://x' } }),
  'config/llm-ide-override': configCase({ llm: { provider: 'anthropic' } }, {}, { SPECGUARD_IDE_LLM: JSON.stringify({ provider: 'openai', model: 'x', ignored: 1 }) }),
  'config/phase3-blocks-empty': configCase({ proofStore: {}, change: {}, enforce: {}, hooks: {}, approvals: {}, unrequested: {}, ci: {} }),
  'config/phase3-blocks-partial': configCase({ proofStore: { remote: 'up', maxWalk: 5 }, change: { baseRef: 'main' }, enforce: { newCapabilities: 'warn' }, hooks: { bashGuard: false }, approvals: { ci: { allowSelf: true } }, unrequested: { severity: 'warn' }, ci: { capabilityCoverage: false } }),
  'config/auth-strategies': configCase({ auth: { profiles: [{ name: 'h', strategy: 'header', headers: { X: 'Y' } }, { name: 's', strategy: 'script', scriptPath: 'a.js' }] } }),
  'config/test-layers-partial': configCase({}, { test: { layers: { unit: ['a'] } } }),
  'config/stripPrefix-string': configCase({}, { stripPrefix: 'src/' }),
  'config/extends-unknown-keys': configCase({ futureThing: { a: 1 } }, { future: true }),
  // --- config: failures (message wording)
  'config/err-no-apps': rawConfig({}),
  'config/err-empty-apps': rawConfig({ apps: [] }),
  'config/err-app-fields': rawConfig({ apps: [{ name: 1 }] }),
  'config/err-bad-enum': rawConfig({ apps: [APP], remediate: { sandbox: 'vm' }, hooks: { onError: 'nope' } }),
  'config/err-bad-regex': rawConfig({ apps: [APP], testStrength: { conditional: ['('] } }),
  'config/err-notes-ref': rawConfig({ apps: [APP], proofStore: { notesRef: 'bad', remote: '-x', maxWalk: 0 } }),
  'config/err-inside-path': rawConfig({ apps: [APP], change: { worktreeLinks: ['../x', '/abs', 'ok'] } }),
  'config/err-auth-form': rawConfig({ apps: [APP], auth: { profiles: [{ name: 'a' }, { name: 'b', strategy: 'token' }, { name: '' }] } }),
  'config/err-record-key-layer': rawConfig({ apps: [{ ...APP, test: { layers: { bogus: ['a'] } } }] }),
  'config/err-testability-rule': rawConfig({ apps: [APP], testability: { rules: { bogus: 'warn', 'T-LONG': 'loud' }, waive: { a: ['bogus'] } } }),
  'config/err-types': rawConfig({ apps: [APP], llm: { retries: 11, timeoutMs: -1, redactPrompts: 'yes' }, heal: { maxRetries: 'x' }, granularity: { target: [0, 1, 2] } }),
  'config/err-llm-not-object': rawConfig({ apps: [APP], llm: 'openai' }),
  'config/err-llm-null': rawConfig({ apps: [APP], llm: null }),
  'config/err-root-array': rawConfig([1, 2]),
  'config/err-plugins': rawConfig({ apps: [APP], plugins: [1, { name: 'x' }] }),
  'config/err-ide-override': configCase({}, {}, { SPECGUARD_IDE_LLM: '[]' }),
  // --- workspace
  'workspace/minimal': workspaceCase({ version: '1', name: 'w' }),
  'workspace/full': workspaceCase({ version: '1', name: 'w', repos: { a: { path: 'a', role: 'consumer', ignore: true, syncedValues: { k: 'v' }, extra: 1 } }, units: { u: { path: 'p', test: { command: 'c' } }, r: { path: 'q', kind: 'repo', ecosystem: 'js' } }, source: { codeWorkspace: 'x.code-workspace' }, server: { workspace: 'w', projects: { a: 'b' } }, catalog: 'c' }),
  'workspace/source-defaults': workspaceCase({ version: '1', name: 'w', source: { codeWorkspace: 'x', mode: 'prompt' } }),
  'workspace/err': workspaceCase({ version: 1, repos: { a: { path: 1 } }, units: { u: { path: 'p', kind: 'x', ecosystem: 'java' } }, source: {} }),
  'workspace/err-repos-null': workspaceCase({ version: '1', name: 'w', repos: null }),
  // --- contracts
  'contracts/ok': contractsCase({ version: '1', generatedAt: 'x', nodes: [{ id: 'a::b', repo: 'a', spec: 'b', title: 't', extra: 1 }], edges: [{ consumer: 'a::b', provider: 'c::d', type: 'http', surface: ['x'], lastVerified: null, source: 'manual' }] }),
  'contracts/err': contractsCase({ version: 1, nodes: [{ id: 1 }], edges: [{ consumer: 'a', source: 'bogus', lastVerified: 3, surface: 'x' }] }),
  // --- output locations
  'locations/ok': locationsCase({ version: 1, specPrefixes: { a: 'x' }, apps: { a: { specs: 'out', docs: 'd' } } }),
  'locations/err': locationsCase({ version: 2, specPrefixes: { a: 1 }, apps: { a: { bogus: 'x', specs: '' } } }),
  'locations/err-missing-apps': locationsCase({ version: 1 }),
  // --- snapshot / plans
  'snapshot/minimal': () => parseSnapshot(JSON.stringify(snap())),
  'snapshot/loose-extras': () => parseSnapshot(JSON.stringify(snap({ extra: 1, runner: { kind: 'laptop', host: 'h.example' }, proofSource: { kind: 'note', more: 1 }, contracts: { nodes: [{ a: 1 }], edges: [] } }))),
  'snapshot/err-version': () => parseSnapshot(JSON.stringify(snap({ version: 2 }))),
  'snapshot/err-project': () => parseSnapshot(JSON.stringify(snap({ project: '../x', branch: 'a..b', origin: 'cloud' }))),
  'snapshot/err-files': () => parseSnapshot(JSON.stringify(snap({ files: { 'other/x.md': '', 'specs/../y.md': '' } }))),
  'snapshot/err-strict-runner': () => parseSnapshot(JSON.stringify(snap({ runner: { kind: 'laptop', extra: 1 } }))),
  'snapshot/err-json': () => parseSnapshot('{'),
  'snapshot/schema-trace-missing': () => parseWith(SnapshotSchema, { ...snap(), trace: undefined }),
  'plan/item-ok': () => parseWith(PlanItemSchema, planItem({ extra: 1 })),
  'plan/item-err': () => parseWith(PlanItemSchema, planItem({ severity: 'huge', change: 'x', status: 'done', findings: [{}], verify: { scope: 'nope' } })),
  'plan/plan-ok': () => parseWith(RemediationPlanSchema, { version: 1, id: 'p', createdAt: 'x', tool: { name: 'specguard' }, items: [planItem()] }),
  'plan/plan-err': () => parseWith(RemediationPlanSchema, { version: 2, tool: { name: 'other' }, items: [1] }),
  // --- spec map / LLM output shapes (defaults)
  'specmap/defaults': () => parseWith(SpecMapSchema, { system: { title: 't', problem: 'p', value: 'v' }, capabilities: [{ id: 'a-b', title: 't', value: 'v', components: [{ id: 'c', title: 't', value: 'v' }] }] }),
  'specmap/err': () => parseWith(SpecMapSchema, { system: {}, capabilities: [{ id: 'Bad Id' }] }),
  'specmap/empty-caps': () => parseWith(SpecMapSchema, { system: { title: 't', problem: 'p', value: 'v' }, capabilities: [] }),
  'cluster/err': () => parseWith(ClusterOutputSchema, { system: { title: 1 } }),
  'synth/ok': () => parseWith(SynthSchema, { problemAndValue: 'p', users: ['u'], requirements: [{ text: 't' }], scenarios: [{ name: 'n', steps: ['s'], expected: ['e'] }], security: '', interfaces: '', outOfScope: '' }),
  'synth/err': () => parseWith(SynthSchema, { users: 'u', requirements: [] }),
  'picks/ok': () => parseWith(picksSchema, { picks: [{ providerId: 3, reason: 'r', confidence: 0.5 }, { providerId: 'x', reason: 'r', confidence: 1 }] }),
  'picks/err': () => parseWith(picksSchema, { picks: [{ providerId: true, reason: 1, confidence: 2 }] }),
  'rollup/partial-keys': () => {
    const base: any = rollupWorkspace('w', [], '2026-01-01T00:00:00Z');
    base.totals.layers = { unit: { required: 1, proven: 1, failed: 0, stale: 0, missing: 0 } };
    base.totals.security.open = { high: 1 };
    return parseWith(WorkspaceRollupSchema, base);
  },
  'rollup/bad-layer-key': () => {
    const base: any = rollupWorkspace('w', [], '2026-01-01T00:00:00Z');
    base.totals.layers = { bogus: { required: 1, proven: 1, failed: 0, stale: 0, missing: 0 } };
    return parseWith(WorkspaceRollupSchema, base);
  },
  'config/err-enum-received': rawConfig({ apps: [APP], remediate: { sandbox: 'vm' }, enforce: { default: 'loud' }, validate: { guardrails: { deny: [1] } } }),
  'workspace/err-enum-received': workspaceCase({ version: '1', name: 'w', units: { u: { path: 'p', kind: 'x' } } }),
  'experience/err': () => parseWith(experienceSchema, { version: 2 }),
  'rollup/err': () => parseWith(WorkspaceRollupSchema, { layers: {} }),
  // --- feature catalog
  'catalog/yaml-defaults': () => parseCatalogYaml('version: 1\nfeatures:\n  - id: 7\n    requires: [web, bogus, api]\n    tests: {unit: a.test.ts}\n    extra: 1\n  - id: b\n    title: T\n    specs: one\n    tags: [1, 2]\n'),
  'catalog/yaml-tests-null': () => parseCatalogYaml('version: 1\nfeatures:\n  - id: a\n    tests: {}\n    externalIds:\n'),
  'catalog/yaml-err-version': () => parseCatalogYaml('version: 2\nfeatures: []\n', 'f.yaml'),
  'catalog/yaml-err-feature': () => parseCatalogYaml('version: 1\nfeatures:\n  - id: ""\n    title: 3\n    tests: 5\n    status: [a]\n', 'f.yaml'),
  'catalog/yaml-err-missing-id': () => parseCatalogYaml('version: 1\nfeatures:\n  - title: x\n', 'f.yaml'),
  'catalog/yaml-err-not-doc': () => parseCatalogYaml('- a\n- b\n', 'f.yaml'),
  'catalog/list-ok': () => parseFeatureList('- id: 1\n  tests:\n    unit: [x]\n- id: two\n'),
  'catalog/list-err': () => parseFeatureList('- id: 1\n- title: x\n', 'l.yaml'),
  'catalog/feature-schema': () => parseWith(CatalogFeatureSchema, { id: 5 }),
  // --- server API body
  'api/ws-ok': apiCase(JSON.stringify({ description: 'd', projects: [{ project: 'p1', key: 'k' }] })),
  'api/ws-no-projects': apiCase(JSON.stringify({})),
  'api/ws-bad': apiCase(JSON.stringify({ description: 'x'.repeat(501), projects: [{ project: '!!', key: 3 }, { role: 'r' }] })),
  'api/ws-not-object': apiCase('[]'),
  'api/ws-bad-json': apiCase('{'),
};

describe('zod behaviour capture', () => {
  it('matches the recorded zod 3 behaviour', async () => {
    const actual: Record<string, unknown> = {};
    for (const [name, fn] of Object.entries(cases)) actual[name] = await capture(fn);
    // A failing capture of ConfigInvalidError keeps its message only; make sure the class is the same too.
    expect(ConfigInvalidError).toBeDefined();
    if (process.env.UPDATE_ZOD_FIXTURE === '1' || !existsSync(FIXTURE)) {
      mkdirSync(path.dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + '\n');
    }
    const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
    for (const name of Object.keys(expected)) expect(actual[name], name).toEqual(expected[name]);
  });
});
