import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/core/llm.js', () => ({ llmGenerateObject: vi.fn(), llmGenerateText: vi.fn(), resolveTargets: vi.fn(() => [{ model: 'm' }]), usesHostAgent: vi.fn(() => false) }));

import { loadConfig } from '../../../src/core/config.js';
import { BUILTIN_EXTRACTORS } from '../../../src/core/endpoints/index.js';
import { readUsageLog } from '../../../src/core/llm-usage.js';
import { llmGenerateObject } from '../../../src/core/llm.js';
import { buildSpecGraph } from '../../../src/core/spec-graph.js';
import { runSpecDraft } from '../../../src/pipelines/spec-draft.js';
import { installStandIn, synthAnswer } from '../../helpers/draft-model.js';
import { makeRepo } from '../../helpers/repo.js';
import { AREAS, FEATURES, generateFixture, type Fixture, type FixtureEndpoint } from './fixture.js';

const mocked = llmGenerateObject as unknown as ReturnType<typeof vi.fn>;
/** The tracked report; rewritten only when SPECGUARD_BENCHMARK_WRITE=1, so a plain test run leaves the tree clean. */
const TRACKED_REPORT = fileURLToPath(new URL('./benchmark-report.json', import.meta.url));
let REPORT = TRACKED_REPORT;
const CAP = 12_000;

/** The stand-in leaves out the endpoints of every fifth file, so the known answer is not 100%. */
const omitted = (files: string[], file: string): boolean => files.indexOf(file) % 5 === 0;

interface Report {
  fixture: { sourceFiles: number; filesOverCap: number; endpoints: number };
  mappedEndpoints: number;
  mappedShare: number;
  capabilities: number;
  modelCalls: Record<string, number>;
  costUsd: number;
}

let dir: string;
let fixture: Fixture;
let report: Report;
let costLine: string;
let extracted: FixtureEndpoint[];

beforeAll(async () => {
  const repo = makeRepo({ granularity: { maxCapabilities: 60 } });
  dir = repo.dir;
  rmSync(path.join(dir, 'src/core/awards.ts'));
  fixture = generateFixture(dir);
  if (process.env.SPECGUARD_BENCHMARK_WRITE !== '1') REPORT = path.join(dir, 'benchmark-report.json');

  const stand = installStandIn(mocked, { ledgerRoot: dir });
  stand.synth = (prompt) => {
    // The stand-in's script: one requirement per endpoint of every owned file it has not been told to skip.
    const owned = new Set([...prompt.matchAll(/^- (src\/\S+\.ts) — /gm)].map((m) => m[1]!));
    const requirements = fixture.endpoints
      .filter((e) => owned.has(e.file) && !omitted(fixture.files, e.file))
      .map((e) => ({ text: `${e.method} ${e.path} answers the request for ${e.file}` }));
    return { ...synthAnswer, requirements: requirements.length > 0 ? requirements : synthAnswer.requirements };
  };

  const run = await runSpecDraft(await loadConfig(dir), { yes: true });
  costLine = run.messages.find((m) => m.startsWith('[cost]')) ?? '';

  // List the endpoints with the extractor SpecGuard already ships.
  const express = BUILTIN_EXTRACTORS.find((e) => e.id === 'express')!;
  extracted = fixture.files.flatMap((file) => (express.defs?.(readFileSync(path.join(dir, file), 'utf8'), file) ?? []).map((h) => ({ method: h.method ?? '', path: h.path, file })));

  // An endpoint is mapped when a capability owning its file has a requirement naming its method and path.
  const graph = await buildSpecGraph(await loadConfig(dir));
  const requirementsOf = new Map<string, string[]>();
  const requirements = (id: string): string[] => {
    if (!requirementsOf.has(id)) {
      const text = readFileSync(path.join(dir, `specs/capabilities/${id}.md`), 'utf8');
      requirementsOf.set(id, text.split('\n').filter((l) => l.startsWith('- [ ] ')));
    }
    return requirementsOf.get(id)!;
  };
  const mapped = extracted.filter((e) => graph.specsForFile(e.file).some((id) => requirements(id).some((r) => r.includes(`${e.method} ${e.path}`))));
  const usage = readUsageLog(dir);
  const map = JSON.parse(readFileSync(path.join(dir, '.specguard/spec-map.json'), 'utf8')) as { capabilities: unknown[] };
  report = {
    fixture: { sourceFiles: fixture.files.length, filesOverCap: fixture.longFiles.length, endpoints: extracted.length },
    mappedEndpoints: mapped.length,
    mappedShare: Math.round((mapped.length / extracted.length) * 10_000) / 10_000,
    capabilities: map.capabilities.length,
    modelCalls: Object.fromEntries(Object.entries(usage.byPipeline).map(([name, t]) => [name, t.calls] as const).sort(([a], [b]) => a.localeCompare(b))),
    costUsd: usage.totals.estimatedUsd,
  };
  writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
}, 180_000);

describe('spec draft benchmark [benchmark]', () => {
  // [claims: capabilities/spec-draft-at-scale#benchmark-fixture-generated]
  it('generates at least 600 source files, some over the per-file cap, and records the routes it declared [fixture]', () => {
    expect(fixture.files.length).toBeGreaterThanOrEqual(600);
    expect(fixture.longFiles.length).toBeGreaterThan(0);
    for (const file of fixture.longFiles) expect(readFileSync(path.join(dir, file), 'utf8').length).toBeGreaterThan(CAP);
    expect(fixture.endpoints.length).toBeGreaterThan(fixture.files.length);
    // What the generator recorded is what the extractor finds in the files.
    const key = (e: FixtureEndpoint): string => `${e.file} ${e.method} ${e.path}`;
    expect(extracted.map(key).sort()).toEqual(fixture.endpoints.map(key).sort());
  });

  // [claims: capabilities/spec-draft-at-scale#benchmark-fixture-generated]
  it("uses invented names only: every path is built from the generator's own words [invented-names]", () => {
    const word = new RegExp(`^src/(${AREAS.join('|')})/(${FEATURES.join('|')})/[a-z]+\\d+\\.ts$`);
    for (const file of fixture.files) expect(file).toMatch(word);
    const tree = readFileSync(path.join(dir, '.specguard/spec-map.md'), 'utf8');
    const ids = tree.match(/^### \S+$/gm) ?? [];
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toMatch(new RegExp(`^### src-(${AREAS.join('|')})-(${AREAS.join('|')})-(${FEATURES.join('|')})$`));
  });

  // [claims: capabilities/spec-draft-at-scale#benchmark-report]
  it('runs the draft end to end and writes the report with the mapped share, capability count, calls by pipeline and cost [report]', () => {
    const written = JSON.parse(readFileSync(REPORT, 'utf8')) as Report;
    expect(written).toEqual(report);
    expect(Object.keys(written).sort()).toEqual(['capabilities', 'costUsd', 'fixture', 'mappedEndpoints', 'mappedShare', 'modelCalls']);
    expect(written.capabilities).toBe(AREAS.length * FEATURES.length);
    expect(Object.keys(written.modelCalls)).toEqual(['cluster', 'spec-draft', 'summarize']);
    expect(written.modelCalls.summarize).toBeGreaterThan(fixture.files.length);
    expect(written.costUsd).toBeGreaterThan(0);
    // The draft's own cost line reports the same figures.
    expect(costLine).toContain(`cost $${written.costUsd.toFixed(4)}`);
  });

  // [claims: capabilities/spec-draft-at-scale#benchmark-no-pass-mark]
  it('equals the known answer the stand-in was scripted to produce, and sets no pass mark [known-answer]', () => {
    const skipped = fixture.endpoints.filter((e) => omitted(fixture.files, e.file)).length;
    const knownShare = Math.round(((fixture.endpoints.length - skipped) / fixture.endpoints.length) * 10_000) / 10_000;
    expect(report.mappedShare).toBe(knownShare);
    expect(report.mappedShare).toBeGreaterThan(0);
    expect(report.mappedShare).toBeLessThan(1);
    expect(Object.keys(report)).not.toContain('passMark');
  });
});
