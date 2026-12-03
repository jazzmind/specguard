import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The LLM chokepoint is mocked per pipeline name: summarize, cluster, spec-draft.
vi.mock('../../src/core/llm.js', () => ({ llmGenerateObject: vi.fn(), llmGenerateText: vi.fn(), resolveTargets: vi.fn(() => [{ model: 'm' }]), usesHostAgent: vi.fn(() => false) }));

import { fileLimits } from '../../src/pipelines/spec-synth.js';
import { loadConfig } from '../../src/core/config.js';
import { llmGenerateObject } from '../../src/core/llm.js';
import { buildSpecGraph } from '../../src/core/spec-graph.js';
import { capabilityTarget, groupAreas, runSpecDraft, scaledTarget } from '../../src/pipelines/spec-draft.js';
import { runSpecIndex } from '../../src/pipelines/spec-index.js';
import { installStandIn } from '../helpers/draft-model.js';
import { makeRepo, type TmpRepo } from '../helpers/repo.js';

const mocked = llmGenerateObject as unknown as ReturnType<typeof vi.fn>;

const synth = {
  problemAndValue: 'Players are rewarded fairly.',
  users: ['A player earns points'],
  requirements: [{ text: 'Points are awarded once per action' }, { text: 'Duplicate awards are rejected' }],
  scenarios: [{ name: 'Award once', steps: ['Perform the action'], expected: ['Points are added'] }],
  security: 'Award state is per user.',
  interfaces: 'awardPoints()',
  outOfScope: 'Redemption.',
};

const cap = (id: string, sources: string[]) => ({
  id,
  title: id.toUpperCase(),
  value: `${id} value`,
  rationale: 'because',
  sources,
  tests: [],
  docs: [],
  specs: [],
  components: [],
});

function cluster(caps: ReturnType<typeof cap>[]) {
  return {
    system: { title: 'Game', problem: 'Players need rewards.', users: ['Players'], value: 'Fun.', nonGoals: ['Payments'] },
    capabilities: caps,
  };
}

let repo: TmpRepo;
const calls = () => mocked.mock.calls.map((c) => (c[0] as { pipeline: string }).pipeline);

beforeEach(() => {
  mocked.mockReset();
  mocked.mockImplementation(async (opts: { pipeline: string }) => {
    if (opts.pipeline === 'summarize') return { summary: 'does a thing' };
    if (opts.pipeline === 'spec-draft') return synth;
    throw new Error(`unexpected pipeline ${opts.pipeline}`);
  });
  repo = makeRepo({ granularity: { target: [2, 3] } });
  repo.write('specs/core/awards.md', '');
  repo.write('src/auth/login.ts', 'export const login = 1;\n');
  repo.write('src/shop/cart.ts', 'export const cart = 1;\n');
  repo.write('src/core/awards.ts', 'export const awards = 1;\n');
});

function clusterReturns(...answers: ReturnType<typeof cluster>[]) {
  const base = mocked.getMockImplementation() as (o: { pipeline: string }) => Promise<unknown>;
  const queue = [...answers];
  mocked.mockImplementation(async (opts: { pipeline: string }) => (opts.pipeline === 'cluster' ? queue.shift() ?? answers[answers.length - 1] : base(opts)));
}

describe('spec draft [spec-draft]', () => {
  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('stops after writing the capability map unless --yes [stop-at-map]', async () => {
    clusterReturns(cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**', 'src/core/**'])]));
    const config = await loadConfig(repo.dir);
    const r = await runSpecDraft(config, {});
    expect(r.exitCode).toBe(0);
    expect(existsSync(path.join(repo.dir, '.specguard/spec-map.json'))).toBe(true);
    expect(readFileSync(path.join(repo.dir, '.specguard/spec-map.md'), 'utf8')).toContain('identity');
    expect(existsSync(path.join(repo.dir, 'specs/capabilities/identity.md'))).toBe(false);
    expect(r.messages.join('\n')).toContain('--from-map');
    expect(calls()).not.toContain('spec-draft');
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('with --yes writes a valid spec tree: system plus one spec per capability [yes-writes-tree]', async () => {
    clusterReturns(cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**', 'src/core/**'])]));
    const config = await loadConfig(repo.dir);
    const r = await runSpecDraft(config, { yes: true, history: ['2026-10-15-x'] });
    expect(r.failed).toBe(0);
    const text = readFileSync(path.join(repo.dir, 'specs/capabilities/identity.md'), 'utf8');
    expect(text).toContain('id: identity');
    expect(text).toContain('  - "src/auth/**"');
    expect(text).toContain('  - "2026-10-15-x"');
    expect(text).toContain('## Problem & Value');
    expect(text).toMatch(/- \[ \] Points are awarded once per action <!-- claim: points-are-awarded-once-per-action -->/);
    expect(readFileSync(path.join(repo.dir, 'specs/system.md'), 'utf8')).toContain('[IDENTITY](capabilities/identity.md)');

    const graph = await buildSpecGraph(await loadConfig(repo.dir));
    expect(graph.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(graph.system?.children.sort()).toEqual(['commerce', 'identity']);
    expect(graph.specsForFile('src/auth/login.ts')).toEqual(['identity']);
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('retries once when the capability count misses the target [retry-on-count]', async () => {
    clusterReturns(cluster([cap('everything', ['src/**'])]), cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    const r = await runSpecDraft(await loadConfig(repo.dir), {});
    expect(calls().filter((p) => p === 'cluster')).toHaveLength(2);
    const map = JSON.parse(readFileSync(path.join(repo.dir, '.specguard/spec-map.json'), 'utf8'));
    expect(map.capabilities.map((c: { id: string }) => c.id)).toEqual(['identity', 'commerce']);
    expect(r.exitCode).toBe(0);
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('drops globs that match nothing and reports unowned files [map-check]', async () => {
    clusterReturns(cluster([cap('identity', ['src/auth/**', 'src/ghost/**']), cap('commerce', ['src/shop/**'])]));
    const r = await runSpecDraft(await loadConfig(repo.dir), {});
    const map = JSON.parse(readFileSync(path.join(repo.dir, '.specguard/spec-map.json'), 'utf8'));
    expect(map.capabilities[0].sources).toEqual(['src/auth/**']);
    expect(r.messages.join('\n')).toContain('src/ghost/**');
    expect(readFileSync(path.join(repo.dir, '.specguard/spec-map.md'), 'utf8')).toContain('src/core/awards.ts');
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('asks again when the model returns an id that is not kebab-case or repeats one, instead of aborting [bad-id-retry]', async () => {
    clusterReturns(cluster([cap('Auth_Service', ['src/auth/**']), cap('commerce', ['src/shop/**'])]), cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    const r = await runSpecDraft(await loadConfig(repo.dir), {});
    expect(r.exitCode).toBe(0);
    const clusterCalls = mocked.mock.calls.map((c) => c[0] as { pipeline: string; prompt: string }).filter((c) => c.pipeline === 'cluster');
    expect(clusterCalls).toHaveLength(2);
    expect(clusterCalls[1].prompt).toContain('was rejected');
    const map = JSON.parse(readFileSync(path.join(repo.dir, '.specguard/spec-map.json'), 'utf8'));
    expect(map.capabilities.map((c: { id: string }) => c.id)).toEqual(['identity', 'commerce']);
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('passes the maintainers\' guidance to the clustering model, on a retry too [guidance]', async () => {
    clusterReturns(cluster([cap('everything', ['src/**'])]), cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    await runSpecDraft(await loadConfig(repo.dir), { guidance: 'Use the capability names Identity and Commerce.' });
    const clusterCalls = mocked.mock.calls.map((c) => c[0] as { pipeline: string; prompt: string }).filter((c) => c.pipeline === 'cluster');
    expect(clusterCalls).toHaveLength(2);
    expect(clusterCalls[0].prompt).toContain('Guidance from the maintainers');
    expect(clusterCalls[0].prompt).toContain('Use the capability names Identity and Commerce.');
    expect(clusterCalls[1].prompt).toContain('Use the capability names Identity and Commerce.');
    expect(clusterCalls[1].prompt).toContain('previous answer had 1 capabilities');
  });

  it('--from-map writes from the edited map and never calls the cluster model [from-map]', async () => {
    clusterReturns(cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    const config = await loadConfig(repo.dir);
    await runSpecDraft(config, {});
    const mapFile = path.join(repo.dir, '.specguard/spec-map.json');
    const map = JSON.parse(readFileSync(mapFile, 'utf8'));
    map.capabilities = map.capabilities.filter((c: { id: string }) => c.id === 'commerce');
    map.capabilities[0].title = 'Shopping';
    await (await import('node:fs/promises')).writeFile(mapFile, JSON.stringify(map));
    mocked.mockClear();
    const r = await runSpecDraft(config, { fromMap: true });
    expect(calls()).not.toContain('cluster');
    expect(existsSync(path.join(repo.dir, 'specs/capabilities/identity.md'))).toBe(false);
    expect(readFileSync(path.join(repo.dir, 'specs/capabilities/commerce.md'), 'utf8')).toContain('title: "Shopping"');
    expect(r.created).toBe(1);
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('skips specs that exist unless --force, and caches file summaries by content [skip-and-cache]', async () => {
    clusterReturns(cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    const config = await loadConfig(repo.dir);
    await runSpecDraft(config, { yes: true });
    const firstSummaries = calls().filter((p) => p === 'summarize').length;
    expect(firstSummaries).toBeGreaterThan(0);
    mocked.mockClear();
    const again = await runSpecDraft(config, { yes: true });
    expect(calls().filter((p) => p === 'summarize')).toHaveLength(0);
    expect(again.skipped).toBe(2);
    const forced = await runSpecDraft(config, { yes: true, force: true });
    expect(forced.created).toBe(2);
  });
});

describe('spec index [spec-index]', () => {
  // [claims: capabilities/spec-authoring#spec-index-refreshes-map]
  it('rewrites only the marked region of system.md [index-region]', async () => {
    clusterReturns(cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    const config = await loadConfig(repo.dir);
    await runSpecDraft(config, { yes: true });
    const sysFile = path.join(repo.dir, 'specs/system.md');
    const handWritten = readFileSync(sysFile, 'utf8').replace('## Non-goals', '## Non-goals\n\nHand-written note.');
    await (await import('node:fs/promises')).writeFile(sysFile, handWritten);
    const capFile = path.join(repo.dir, 'specs/capabilities/identity.md');
    await (await import('node:fs/promises')).writeFile(capFile, readFileSync(capFile, 'utf8').replace('value: "identity value"', 'value: "A new value"'));
    const r = await runSpecIndex(await loadConfig(repo.dir));
    expect(r.updated).toBe(1);
    const after = readFileSync(sysFile, 'utf8');
    expect(after).toContain('A new value');
    expect(after).toContain('Hand-written note.');
    expect((await runSpecIndex(await loadConfig(repo.dir))).updated).toBe(0);
  });

  it('fails clearly when there is no system spec [index-no-system]', async () => {
    const r = await runSpecIndex(await loadConfig(repo.dir));
    expect(r.exitCode).toBe(1);
    expect(r.messages.join(' ')).toContain('system.md');
  });

  // [claims: capabilities/spec-authoring#spec-draft-proposes-map]
  it('rewrites cached summaries when the summarising model changes, and reuses them otherwise [summary-cache-key]', async () => {
    const resolve = (await import('../../src/core/llm.js')).resolveTargets as unknown as ReturnType<typeof vi.fn>;
    clusterReturns(cluster([cap('identity', ['src/auth/**']), cap('commerce', ['src/shop/**'])]));
    const summarizeCalls = () => mocked.mock.calls.filter((c) => (c[0] as { pipeline: string }).pipeline === 'summarize').length;
    await runSpecDraft(await loadConfig(repo.dir), {});
    const first = summarizeCalls();
    expect(first).toBeGreaterThan(0);
    await runSpecDraft(await loadConfig(repo.dir), {});
    expect(summarizeCalls()).toBe(first);
    resolve.mockReturnValue([{ model: 'a-better-model' }]);
    await runSpecDraft(await loadConfig(repo.dir), {});
    expect(summarizeCalls()).toBe(first * 2);
    resolve.mockReturnValue([{ model: 'm' }]);
  });
});

// --- spec draft at scale ---------------------------------------------------------------------------------------------

const fn = (name: string, fill = 205): string => `export function ${name}(x: number): number {\n${'  // filler line of padding text\n'.repeat(fill)}  return x;\n}\n\n`;
const bigFile = (): string => ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map((n) => fn(n)).join('');

/** A repository with nothing in it but its config. */
function freshRepo(extra: Record<string, unknown> = {}): TmpRepo {
  const r = makeRepo(extra);
  rmSync(path.join(r.dir, 'src/core/awards.ts'));
  return r;
}

/** `count` small files spread over `areas` areas of `dirs` directories each: src/a0/d0/f0.ts ... */
function spread(r: TmpRepo, count: number, areas: number, dirs: number): void {
  for (let i = 0; i < count; i += 1) r.write(`src/a${i % areas}/d${Math.floor(i / areas) % dirs}/f${i}.ts`, `export const f${i} = ${i};\n`);
}

describe('capability target [target]', () => {
  // [claims: capabilities/spec-draft-at-scale#target-grows-with-repository]
  it('keeps 8-15 below the level threshold and grows with the file count above it, capped by maxCapabilities', () => {
    expect(capabilityTarget(120, {})).toEqual(scaledTarget(120));
    expect(capabilityTarget(400, {})).toEqual([8, 15]);
    expect(capabilityTarget(1200, {})).toEqual([20, 40]);
    expect(capabilityTarget(2500, {})).toEqual([42, 84]);
    expect(capabilityTarget(1200, { maxCapabilities: 30 })).toEqual([20, 30]);
    expect(capabilityTarget(1200, { maxCapabilities: 10 })).toEqual([10, 10]);
    expect(capabilityTarget(150, { levelThreshold: 100 })).toEqual([3, 5]);
    expect(capabilityTarget(150, {})).toEqual(scaledTarget(150));
  });

  // [claims: capabilities/spec-draft-at-scale#target-grows-with-repository]
  it('always uses an explicit granularity.target as given', () => {
    expect(capabilityTarget(5000, { target: [3, 4], maxCapabilities: 2 })).toEqual([3, 4]);
    expect(capabilityTarget(10, { target: [8, 15] })).toEqual([8, 15]);
  });
});

describe('spec draft at scale [scale]', () => {
  let stand: ReturnType<typeof installStandIn>;
  const clusterPrompts = (): string[] => stand.prompts('cluster');

  beforeEach(() => {
    stand = installStandIn(mocked);
  });

  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  // [claims: capabilities/spec-draft-at-scale#composed-file-summary]
  // [claims: capabilities/spec-draft-at-scale#piece-cache]
  it('summarises a 40,000-character file whole, by piece, and re-summarises only the piece that changed [large-file]', async () => {
    repo = freshRepo();
    repo.write('src/big/engine.ts', bigFile());
    expect(bigFile().length).toBeGreaterThan(39_000);
    const config = await loadConfig(repo.dir);
    await runSpecDraft(config, { yes: true });

    const pieceCalls = stand.prompts('summarize').filter((p) => p.includes('--- SOURCE START ---'));
    const composeCalls = stand.prompts('summarize').filter((p) => !p.includes('--- SOURCE START ---'));
    expect(pieceCalls).toHaveLength(6);
    expect(composeCalls).toHaveLength(1);
    for (const call of stand.calls) expect(call.prompt).not.toContain('(truncated)');
    // The model answered the composition with 500 characters; the file's summary is held to 240 like any other.
    const line = clusterPrompts()[0]!.split('\n').find((l) => l.startsWith('src/big/engine.ts — '))!;
    expect(line.length).toBeLessThanOrEqual('src/big/engine.ts — '.length + 240);

    stand.calls.length = 0;
    writeFileSync(path.join(repo.dir, 'src/big/engine.ts'), bigFile().replace(fn('gamma'), fn('gamma', 206)));
    await runSpecDraft(config, { yes: true });
    expect(stand.prompts('summarize').filter((p) => p.includes('--- SOURCE START ---'))).toHaveLength(1);
    expect(stand.prompts('summarize').filter((p) => !p.includes('--- SOURCE START ---'))).toHaveLength(1);
  });

  // [claims: capabilities/spec-draft-at-scale#key-file-outline]
  it('shows a file over the cap to the synthesis model as an outline of its symbols and piece summaries [outline]', async () => {
    repo = freshRepo();
    repo.write('src/big/engine.ts', bigFile());
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    const prompt = stand.prompts('spec-draft')[0]!;
    expect(prompt).not.toContain('(truncated)');
    expect(prompt).toContain('export function alpha(x: number): number');
    expect(prompt).toContain('export function zeta(x: number): number');
    expect(prompt).toContain('does a thing');
    expect(prompt).not.toContain('filler line of padding text');
  });

  // [claims: capabilities/spec-draft-at-scale#key-file-outline]
  it('counts the outline, not 12,000 characters, against the key-file budget [outline-budget]', async () => {
    repo = freshRepo();
    // A handler is listed first among the key files, so the budget it takes decides how many small files still fit.
    repo.write('src/big/handler.ts', bigFile());
    for (let i = 0; i < 14; i += 1) repo.write(`src/big/small${i}.ts`, `// ${'padding '.repeat(180)}\nexport const s${i} = ${i};\n`);
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    const prompt = stand.prompts('spec-draft')[0]!;
    const keyBlocks = prompt.slice(prompt.indexOf('Key source files:')).match(/^### src\//gm) ?? [];
    expect(keyBlocks.length).toBeGreaterThanOrEqual(13);
  });

  // [claims: capabilities/spec-draft-at-scale#levelled-clustering]
  // [claims: capabilities/spec-draft-at-scale#target-grows-with-repository]
  it('clusters a small repository in one call asking for 8 to 15 capabilities [small-one-call]', async () => {
    repo = freshRepo();
    spread(repo, 120, 1, 10);
    await runSpecDraft(await loadConfig(repo.dir), {});
    expect(stand.count('cluster')).toBe(1);
    expect(clusterPrompts()[0]).toContain('between 8 and 15 capabilities');
    expect(clusterPrompts()[0]).not.toContain('Area results:');
  });

  // [claims: capabilities/spec-draft-at-scale#levelled-clustering]
  // [claims: capabilities/spec-draft-at-scale#target-grows-with-repository]
  it('clusters a large repository by area, then merges once, into a count that grows with it [levelled]', async () => {
    repo = freshRepo({ granularity: { maxCapabilities: 60 } });
    spread(repo, 1200, 6, 4);
    const r = await runSpecDraft(await loadConfig(repo.dir), {});
    const areaCalls = clusterPrompts().filter((p) => !p.includes('Area results:'));
    const mergeCalls = clusterPrompts().filter((p) => p.includes('Area results:'));
    expect(areaCalls).toHaveLength(6);
    expect(mergeCalls).toHaveLength(1);
    // Each area call sees the files of one area only.
    for (const p of areaCalls) expect(new Set([...p.matchAll(/^src\/(a\d)\//gm)].map((m) => m[1])).size).toBe(1);
    expect(mergeCalls[0]).toContain('between 20 and 40 capabilities');
    const map = JSON.parse(readFileSync(path.join(repo.dir, '.specguard/spec-map.json'), 'utf8')) as { capabilities: unknown[] };
    expect(map.capabilities.length).toBe(24);
    expect(r.exitCode).toBe(0);
  });

  // [claims: capabilities/spec-draft-at-scale#levelled-map-checks]
  it('owns every file, drops globs that match nothing, and applies guidance and the count retry to the merge call [levelled-checks]', async () => {
    type Cap = { id: string; sources: string[] };
    const firstAnswers: Array<{ name: string; first: (caps: Cap[]) => Cap[]; nudge: string }> = [
      { name: 'malformed id', first: (caps) => [{ ...caps[0]!, id: 'Not_Kebab' }, ...caps.slice(1)], nudge: 'was rejected' },
      { name: 'too few capabilities', first: (caps) => caps.slice(0, 3), nudge: 'previous answer had 3 capabilities' },
    ];
    for (const variant of firstAnswers) {
      stand = installStandIn(mocked);
      repo = freshRepo({ granularity: { levelThreshold: 100, target: [10, 14] } });
      spread(repo, 240, 4, 3);
      const base = mocked.getMockImplementation() as (o: { pipeline: string; prompt: string }) => Promise<unknown>;
      let merges = 0;
      mocked.mockImplementation(async (o: { pipeline: string; prompt: string }) => {
        const answer = (await base(o)) as { capabilities: Cap[] };
        if (o.pipeline !== 'cluster' || !o.prompt.includes('Area results:')) return answer;
        merges += 1;
        // The first merge answer is faulty; the second is enough, with one capability owning nothing real.
        if (merges === 1) return { ...answer, capabilities: variant.first(answer.capabilities) };
        return { ...answer, capabilities: [...answer.capabilities, { ...answer.capabilities[0]!, id: 'ghosts', sources: ['src/ghost/**'] }] };
      });
      const r = await runSpecDraft(await loadConfig(repo.dir), { guidance: 'Name capabilities after their directory.' });
      const mergePrompts = stand.prompts('cluster').filter((p) => p.includes('Area results:'));
      expect(mergePrompts, variant.name).toHaveLength(2);
      for (const p of mergePrompts) expect(p).toContain('Name capabilities after their directory.');
      expect(mergePrompts[1], variant.name).toContain(variant.nudge);
      const map = JSON.parse(readFileSync(path.join(repo.dir, '.specguard/spec-map.json'), 'utf8')) as { capabilities: Cap[] };
      const ids = map.capabilities.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every((id) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))).toBe(true);
      expect(map.capabilities.flatMap((c) => c.sources)).not.toContain('src/ghost/**');
      expect(r.messages.join('\n')).toContain('src/ghost/**');
      expect(readFileSync(path.join(repo.dir, '.specguard/spec-map.md'), 'utf8')).not.toContain('Unowned source files');
    }
  });

  // [claims: capabilities/spec-draft-at-scale#run-cost-line]
  it('ends with one line giving the model calls by pipeline and the cost from the usage ledger, also in the result messages [cost-line]', async () => {
    repo = freshRepo({ granularity: { target: [2, 3] } });
    repo.write('src/auth/login.ts', 'export const login = 1;\n');
    repo.write('src/shop/cart.ts', 'export const cart = 1;\n');
    repo.write('src/core/awards.ts', 'export const awards = 1;\n');
    stand.ledgerRoot = repo.dir;
    const lines: string[] = [];
    const r = await runSpecDraft(await loadConfig(repo.dir), { yes: true, onLog: (l) => lines.push(l) });
    const cost = r.messages.filter((m) => m.startsWith('[cost]'));
    expect(cost).toHaveLength(1);
    expect(cost[0]).toBe('[cost] model calls: cluster 1, spec-draft 3, summarize 3; cost $0.0700 from the usage ledger');
    expect(r.messages[r.messages.length - 1]).toBe(cost[0]);
    expect(lines).toContain(cost[0]);
  });
});

describe('spec draft file limits [limits]', () => {
  let stand: ReturnType<typeof installStandIn>;
  const summarizePrompts = (): string[] => stand.prompts('summarize');
  const sent = (): number => summarizePrompts().reduce((n, p) => n + p.length, 0);

  beforeEach(() => {
    stand = installStandIn(mocked);
    repo = freshRepo();
    repo.write('src/app/main.ts', 'export const main = 1;\n');
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('never sends a piece longer than the cap for a file that is one very long line [long-line]', async () => {
    repo.write('src/app/min.ts', `export const data = "${'z'.repeat(300_000)}";`);
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    const pieces = summarizePrompts().filter((p) => p.includes('src/app/min.ts') && p.includes('--- SOURCE START ---'));
    expect(pieces.length).toBeGreaterThan(20);
    for (const p of pieces) expect(p.length).toBeLessThan(12_000 + 400);
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('summarises at most the configured number of pieces of one file and says so in its summary [piece-cap]', async () => {
    repo = freshRepo({ granularity: { maxPiecesPerFile: 3 } });
    repo.write('src/app/big.ts', bigFile());
    const lines: string[] = [];
    await runSpecDraft(await loadConfig(repo.dir), { yes: true, onLog: (l) => lines.push(l) });
    expect(summarizePrompts().filter((p) => p.includes('--- SOURCE START ---'))).toHaveLength(3);
    const compose = summarizePrompts().find((p) => p.includes('Combine'))!;
    expect(compose).toContain('Only its first 3 parts of 6 were read');
    expect(lines.some((l) => l.startsWith('[warn] src/app/big.ts: 6 parts; only the first 3'))).toBe(true);
    const line = stand.prompts('cluster')[0]!.split('\n').find((l) => l.startsWith('src/app/big.ts — '))!;
    expect(line).toContain('[partial: 3 later part(s)');
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('skips a file over the size ceiling and logs it, so it costs no call [oversized]', async () => {
    repo = freshRepo({ granularity: { maxFileBytes: 50_000 } });
    repo.write('src/app/main.ts', 'export const main = 1;\n');
    repo.write('src/app/generated.ts', `export const t = [\n${'  1,\n'.repeat(20_000)}];\n`);
    const lines: string[] = [];
    await runSpecDraft(await loadConfig(repo.dir), { yes: true, onLog: (l) => lines.push(l) });
    expect(summarizePrompts().some((p) => p.includes('generated.ts'))).toBe(false);
    expect(summarizePrompts()).toHaveLength(1);
    expect(lines.some((l) => l.startsWith('[skip] src/app/generated.ts: ') && l.includes('over the 50000 limit'))).toBe(true);
    expect(sent()).toBeLessThan(2_000);
    // The file is still owned and the draft is complete.
    for (const c of stand.calls.filter((c) => c.pipeline === 'spec-draft')) expect(c.prompt).not.toContain('  1,\n  1,\n');
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('skips a file with a NUL byte in its first 8 KB and logs it [binary]', async () => {
    repo.write('src/app/blob.ts', `PK\u0003\u0004\0\0${'q'.repeat(30_000)}`);
    const lines: string[] = [];
    await runSpecDraft(await loadConfig(repo.dir), { yes: true, onLog: (l) => lines.push(l) });
    expect(summarizePrompts().some((p) => p.includes('blob.ts'))).toBe(false);
    expect(lines).toContain('[skip] src/app/blob.ts: looks binary; not summarised');
    for (const c of stand.calls) expect(c.prompt).not.toContain('qqqqqqqq');
  });
});

describe('spec draft file limits, edge cases [limits-edge]', () => {
  let stand: ReturnType<typeof installStandIn>;
  beforeEach(() => {
    stand = installStandIn(mocked);
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('sends only the first piece of a large file when maxPiecesPerFile is 1, never the whole file [one-piece]', async () => {
    repo = freshRepo({ granularity: { maxPiecesPerFile: 1 } });
    repo.write('src/app/huge.ts', Array.from({ length: 30 }, (_, i) => fn(`f${i}`)).join(''));
    expect(readFileSync(path.join(repo.dir, 'src/app/huge.ts'), 'utf8').length).toBeGreaterThan(200_000);
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    const sent = stand.prompts('summarize');
    expect(sent.filter((p) => p.includes('--- SOURCE START ---'))).toHaveLength(1);
    for (const p of sent) expect(p.length).toBeLessThan(12_500);
    const synth = stand.prompts('spec-draft')[0]!;
    expect(synth).toContain('outline of the first 1 of ');
    expect(synth.length).toBeLessThan(40_000);
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('counts bytes, not characters, against maxFileBytes, and says so in the skip line [bytes]', async () => {
    repo = freshRepo({ granularity: { maxFileBytes: 10_000 } });
    repo.write('src/app/main.ts', 'export const main = 1;\n');
    repo.write('src/app/wide.ts', `export const w = "${'日'.repeat(4_000)}";\n`);
    const lines: string[] = [];
    await runSpecDraft(await loadConfig(repo.dir), { yes: true, onLog: (l) => lines.push(l) });
    expect(readFileSync(path.join(repo.dir, 'src/app/wide.ts'), 'utf8').length).toBeLessThan(10_000);
    expect(stand.prompts('summarize').some((p) => p.includes('wide.ts'))).toBe(false);
    expect(lines.some((l) => l.startsWith('[skip] src/app/wide.ts: 12') && l.includes('bytes is over the 10000 limit'))).toBe(true);
  });

  // [claims: capabilities/spec-draft-at-scale#limit-ceilings]
  it('lowers a configured limit above its hard ceiling and warns [ceilings]', async () => {
    const warnings: string[] = [];
    const config = { granularity: { maxFileBytes: 50_000_000, maxPiecesPerFile: 9_999 } } as never;
    expect(fileLimits(config, (l) => warnings.push(l))).toEqual({ maxBytes: 5_000_000, maxPieces: 200 });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('maxFileBytes');
    expect(fileLimits({ granularity: { maxFileBytes: 5_000_000, maxPiecesPerFile: 200 } } as never, (l) => warnings.push(l))).toEqual({ maxBytes: 5_000_000, maxPieces: 200 });
    expect(warnings).toHaveLength(2);

    repo = freshRepo({ granularity: { maxFileBytes: 50_000_000 } });
    repo.write('src/app/main.ts', 'export const main = 1;\n');
    const lines: string[] = [];
    await runSpecDraft(await loadConfig(repo.dir), { yes: true, onLog: (l) => lines.push(l) });
    expect(lines.some((l) => l.includes('granularity.maxFileBytes 50000000 is above the ceiling of 5000000'))).toBe(true);
  });
});

describe('spec draft area bounds [areas]', () => {
  // [claims: capabilities/spec-draft-at-scale#area-bounds]
  it('folds tiny areas together and caps the number of areas [group-areas]', () => {
    const rels = Array.from({ length: 450 }, (_, i) => `src/d${i}/f${i}.ts`);
    const unbounded = groupAreas(rels, 400);
    expect(unbounded.size).toBe(450);
    const bounded = groupAreas(rels, 400, { minSize: 10, maxAreas: 30 });
    expect(bounded.size).toBeLessThanOrEqual(30);
    expect([...bounded.values()].flat().sort()).toEqual([...rels].sort());
    const capped = groupAreas([...rels, ...Array.from({ length: 200 }, (_, i) => `lib/big${i % 5}/f${i}.ts`)], 400, { maxAreas: 4 });
    expect(capped.size).toBeLessThanOrEqual(4);
  });

  // [claims: capabilities/spec-draft-at-scale#area-bounds]
  it('stops merging areas before one would hold more than the level threshold of files [merge-limit]', async () => {
    const rels = Array.from({ length: 1_200 }, (_, i) => `src/a${i % 10}/d${Math.floor(i / 10) % 10}/f${i}.ts`);
    const areas = groupAreas(rels, 400, { maxAreas: 2 });
    expect(areas.size).toBe(5);
    for (const members of areas.values()) expect(members.length).toBeLessThanOrEqual(400);

    const stand = installStandIn(mocked);
    repo = freshRepo({ granularity: { target: [1, 1] } });
    spread(repo, 1_200, 10, 10);
    await runSpecDraft(await loadConfig(repo.dir), {});
    const areaCalls = stand.prompts('cluster').filter((p) => !p.includes('Area results:'));
    expect(areaCalls.length).toBeGreaterThanOrEqual(5);
    for (const p of areaCalls) expect((p.match(/^src\/\S+\.ts — /gm) ?? []).length).toBeLessThanOrEqual(400);
  });

  // [claims: capabilities/spec-draft-at-scale#area-bounds]
  it('keeps the clustering calls bounded for 450 one-file directories [tiny-directories]', async () => {
    const stand = installStandIn(mocked);
    repo = freshRepo();
    for (let i = 0; i < 450; i += 1) repo.write(`src/d${i}/f${i}.ts`, `export const f${i} = ${i};\n`);
    await runSpecDraft(await loadConfig(repo.dir), {});
    const target = capabilityTarget(450, {});
    // At most 2x the upper target in areas, each asked at most twice (the count retry), plus the merge.
    expect(stand.count('cluster')).toBeLessThanOrEqual(2 * (2 * target[1] + 1));
    expect(stand.count('cluster')).toBeLessThan(450 / 4);
  });
});
