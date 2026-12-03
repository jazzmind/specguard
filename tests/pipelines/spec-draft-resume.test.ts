import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/llm.js', () => ({ llmGenerateObject: vi.fn(), llmGenerateText: vi.fn(), resolveTargets: vi.fn(() => [{ model: 'm' }]), usesHostAgent: vi.fn(() => false) }));

import { loadConfig } from '../../src/core/config.js';
import { llmGenerateObject } from '../../src/core/llm.js';
import { runSpecDraft } from '../../src/pipelines/spec-draft.js';
import { installStandIn } from '../helpers/draft-model.js';
import { makeRepo, type TmpRepo } from '../helpers/repo.js';

const mocked = llmGenerateObject as unknown as ReturnType<typeof vi.fn>;

const FILES = 600;
const CAPABILITIES = 16;
const PROGRESS = '.specguard/cache/spec-draft-progress.json';

let repo: TmpRepo;
let stand: ReturnType<typeof installStandIn>;

interface Progress {
  inventoryHash: string;
  summaries: string[];
  mapWritten: boolean;
  specs: string[];
  systemWritten: boolean;
}
const progress = (): Progress => JSON.parse(readFileSync(path.join(repo.dir, PROGRESS), 'utf8')) as Progress;
const specFiles = (): string[] => readdirSync(path.join(repo.dir, 'specs/capabilities')).filter((f) => f.endsWith('.md'));

/** 600 files in 4 areas of 4 directories: one 16-capability map at the top level. */
function build(): void {
  repo = makeRepo();
  rmSync(path.join(repo.dir, 'src/core/awards.ts'));
  for (let i = 0; i < FILES; i += 1) repo.write(`src/a${i % 4}/d${Math.floor(i / 4) % 4}/f${i}.ts`, `export const f${i} = ${i};\n`);
}

beforeEach(() => {
  stand = installStandIn(mocked);
  build();
});

describe('spec draft resume [resume]', () => {
  // [claims: capabilities/spec-draft-at-scale#resume-repeats-nothing]
  // [claims: capabilities/spec-draft-at-scale#progress-written-per-step]
  it('continues an interrupted run from the clustering step without paying for the summaries again [summaries]', async () => {
    const config = await loadConfig(repo.dir);
    stand.failSummariesFrom = 300;
    await expect(runSpecDraft(config, { yes: true })).rejects.toThrow('rate limit');
    expect(progress().summaries).toHaveLength(299);
    expect(stand.count('cluster')).toBe(0);

    stand.failSummariesFrom = undefined;
    stand.calls.length = 0;
    const r = await runSpecDraft(config, { yes: true });
    expect(r.exitCode).toBe(0);
    expect(stand.count('summarize')).toBe(FILES - 299);
    expect(stand.count('cluster')).toBe(5); // four areas and one merge: a single levelled pass
    expect(stand.count('spec-draft')).toBe(CAPABILITIES);
    expect(specFiles()).toHaveLength(CAPABILITIES);
    expect(existsSync(path.join(repo.dir, 'specs/system.md'))).toBe(true);
  });

  // [claims: capabilities/spec-draft-at-scale#resume-repeats-nothing]
  it('does not cluster the areas again when only the merge was interrupted [merge]', async () => {
    const config = await loadConfig(repo.dir);
    stand.failMerge = true;
    await expect(runSpecDraft(config, { yes: true })).rejects.toThrow('connection lost');
    expect(stand.count('summarize')).toBe(FILES);
    expect(stand.count('cluster')).toBe(5);

    stand.failMerge = false;
    stand.calls.length = 0;
    await runSpecDraft(config, { yes: true });
    expect(stand.count('summarize')).toBe(0);
    expect(stand.count('cluster')).toBe(1);
    expect(specFiles()).toHaveLength(CAPABILITIES);
  });

  // [claims: capabilities/spec-draft-at-scale#resume-repeats-nothing]
  it('does not cluster or summarise again, nor synthesise a spec already written, after a synthesis interruption [specs]', async () => {
    const config = await loadConfig(repo.dir);
    stand.failSynthFrom = 6;
    const first = await runSpecDraft(config, { yes: true });
    expect(first.failed).toBe(CAPABILITIES - 5);
    expect(specFiles()).toHaveLength(5);

    stand.failSynthFrom = undefined;
    stand.calls.length = 0;
    const second = await runSpecDraft(config, { yes: true });
    expect(second.failed).toBe(0);
    expect(stand.count('summarize')).toBe(0);
    expect(stand.count('cluster')).toBe(0);
    expect(stand.count('spec-draft')).toBe(CAPABILITIES - 5);
    expect(specFiles()).toHaveLength(CAPABILITIES);
  });

  // [claims: capabilities/spec-draft-at-scale#resume-repeats-nothing]
  it('reuses the map written by a run that stopped for review, so `--yes` afterwards does not cluster again [stopped-at-map]', async () => {
    const config = await loadConfig(repo.dir);
    await runSpecDraft(config, {});
    expect(stand.count('cluster')).toBe(5);
    stand.calls.length = 0;
    await runSpecDraft(config, { yes: true });
    expect(stand.count('cluster')).toBe(0);
    expect(stand.count('summarize')).toBe(0);
    expect(specFiles()).toHaveLength(CAPABILITIES);
  });

  // [claims: capabilities/spec-draft-at-scale#progress-written-per-step]
  it('writes the progress file at the end of every step, not only at the end of the run [per-step]', async () => {
    const config = await loadConfig(repo.dir);
    const seen: Record<string, Progress> = {};
    let synths = 0;
    stand.onCall = (call) => {
      // Each of these is the first call of the next step: what the previous step finished must already be on disk.
      if (call.pipeline === 'cluster' && call.prompt.includes('Area results:')) seen.beforeMerge = progress();
      if (call.pipeline === 'spec-draft') {
        synths += 1;
        if (synths === 1) seen.beforeFirstSpec = progress();
        if (synths === 4) seen.beforeFourthSpec = progress();
      }
    };
    await runSpecDraft(config, { yes: true });
    expect(seen.beforeMerge!.summaries).toHaveLength(FILES);
    expect(seen.beforeMerge!.mapWritten).toBe(false);
    expect(seen.beforeFirstSpec!.mapWritten).toBe(true);
    expect(seen.beforeFirstSpec!.specs).toHaveLength(0);
    expect(seen.beforeFourthSpec!.specs).toHaveLength(3);
    expect(seen.beforeFourthSpec!.systemWritten).toBe(false);
    const done = progress();
    expect(done.specs).toHaveLength(CAPABILITIES);
    expect(done.systemWritten).toBe(true);
    expect(done.inventoryHash).toMatch(/^[0-9a-f]+$/);
    // Hashes, summaries and ids only: no source text.
    expect(readFileSync(path.join(repo.dir, PROGRESS), 'utf8')).not.toContain('export const');
  });
});

describe('spec draft progress invalidation [invalidation]', () => {
  /** A run that stopped after the area clustering, leaving progress behind. */
  async function interrupted(): Promise<void> {
    stand.failMerge = true;
    await expect(runSpecDraft(await loadConfig(repo.dir), { yes: true })).rejects.toThrow('connection lost');
    stand.failMerge = false;
    stand.calls.length = 0;
  }

  // [claims: capabilities/spec-draft-at-scale#progress-invalidation]
  it('discards progress when the inventory changes, and summarises only the file that changed [inventory]', async () => {
    await interrupted();
    const before = progress().inventoryHash;
    writeFileSync(path.join(repo.dir, 'src/a0/d0/f0.ts'), 'export const f0 = 999;\n');
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    expect(stand.count('cluster')).toBe(5);
    expect(stand.count('summarize')).toBe(1);
    expect(progress().inventoryHash).not.toBe(before);
  });

  // [claims: capabilities/spec-draft-at-scale#resume-settings]
  it('discards progress when a setting that shapes the draft changes, and keeps it when none does [settings]', async () => {
    await interrupted();
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    // Same settings: only the merge was left.
    expect(stand.count('cluster')).toBe(1);

    await interrupted();
    const cfg = JSON.parse(readFileSync(path.join(repo.dir, '.specguard/config.json'), 'utf8')) as Record<string, unknown>;
    cfg.granularity = { levelThreshold: 300 };
    writeFileSync(path.join(repo.dir, '.specguard/config.json'), JSON.stringify(cfg));
    await runSpecDraft(await loadConfig(repo.dir), { yes: true });
    // New settings: the areas are clustered again as well as merged.
    expect(stand.count('cluster')).toBe(5);
  });

  // [claims: capabilities/spec-draft-at-scale#map-edit-invalidates]
  it('does not skip specs written from an older map when --force follows an edited map [edited-map]', async () => {
    const config = await loadConfig(repo.dir);
    stand.failSynthFrom = 6;
    await runSpecDraft(config, { yes: true });
    expect(progress().specs).toHaveLength(5);

    const mapFile = path.join(repo.dir, '.specguard/spec-map.json');
    const map = JSON.parse(readFileSync(mapFile, 'utf8')) as { capabilities: Array<{ title: string }> };
    map.capabilities[0]!.title = 'Edited title';
    writeFileSync(mapFile, JSON.stringify(map));

    stand.failSynthFrom = undefined;
    stand.calls.length = 0;
    await runSpecDraft(config, { yes: true, fromMap: true, force: true });
    expect(stand.count('spec-draft')).toBe(CAPABILITIES);
  });

  // [claims: capabilities/spec-draft-at-scale#progress-invalidation]
  it('discards progress with --restart, keeping the cached summaries [restart]', async () => {
    await interrupted();
    await runSpecDraft(await loadConfig(repo.dir), { yes: true, restart: true });
    expect(stand.count('cluster')).toBe(5);
    expect(stand.count('summarize')).toBe(0);
    expect(specFiles()).toHaveLength(CAPABILITIES);
  });

  // [claims: capabilities/spec-draft-at-scale#progress-invalidation]
  it('overwrites existing specs with --force while reusing cached summaries [force]', async () => {
    const config = await loadConfig(repo.dir);
    await runSpecDraft(config, { yes: true });
    stand.calls.length = 0;
    const plain = await runSpecDraft(config, { yes: true });
    expect(plain.skipped).toBe(CAPABILITIES);
    expect(stand.count('spec-draft')).toBe(0);

    stand.calls.length = 0;
    const forced = await runSpecDraft(config, { yes: true, force: true });
    expect(forced.created).toBe(CAPABILITIES);
    expect(stand.count('spec-draft')).toBe(CAPABILITIES);
    expect(stand.count('summarize')).toBe(0);
  });
});
