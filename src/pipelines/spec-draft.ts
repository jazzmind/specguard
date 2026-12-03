/**
 * `specguard spec draft`: write functional specs for an existing codebase.
 *
 * Inventory (no LLM) -> summarise each file (fast model, cached, by piece when long) -> cluster
 * into capabilities (frontier model; in two levels, by area and then merged, on a large repository)
 * -> a reviewable capability map -> synthesise one spec per capability. The run stops after the map
 * unless `--yes` is given; `--from-map` continues from the (edited) map. Progress is recorded after
 * every step, so a run that stops is continued by running the same command again.
 *
 * Spec: specs/capabilities/spec-authoring.md, specs/capabilities/spec-draft-at-scale.md
 */
import path from 'node:path';

import { ExitCode } from '../core/exit-codes.js';
import { AgentWorkPendingError } from '../core/agent-work.js';
import { llmGenerateObject } from '../core/llm.js';
import { readUsageLog } from '../core/llm-usage.js';
import { mergeClaims } from '../core/claim-migration.js';
import { expandGlobs, fileExists, readFile } from '../core/reader.js';
import { CallTally, freshProgress, hashValue, inventoryHashOf, readProgress, writeProgress, type DraftProgress } from '../core/spec-draft-progress.js';
import { specsRootDir } from '../core/spec-key.js';
import {
  checkSpecMap,
  ClusterOutputSchema,
  readSpecMap,
  SPEC_MAP_JSON,
  SpecMapSchema,
  writeSpecMap,
  type MapCheck,
  type SpecMap,
} from '../core/spec-map.js';
import { renderCapabilitySpec } from '../core/spec-render.js';
import type { GranularityConfig, PipelineResult, SpecGuardConfig } from '../core/types.js';
import { emptyResult } from '../core/types.js';
import { writeFile } from '../core/writer.js';
import {
  collectSourceFiles,
  collectTestFiles,
  fileLimits,
  rootOf,
  summarizeFiles,
  synthesizeCapability,
  toCapabilityDoc,
  type SourceFile,
} from './spec-synth.js';
import { writeSystemSpec } from './spec-index.js';

export interface SpecDraftOpts {
  /** Write the specs without stopping at the map for review. */
  yes?: boolean;
  /** Continue from `.specguard/spec-map.json`. */
  fromMap?: boolean;
  /** Overwrite specs that already exist. */
  force?: boolean;
  /** Start again: forget what an earlier run finished. Cached summaries are still used. */
  restart?: boolean;
  /** Ids of `specs/history` entries to link from every generated spec. */
  history?: string[];
  /** Maintainers' steer for the clustering, such as capability names to use. Followed unless the material contradicts it. */
  guidance?: string;
  onLog?: (line: string) => void;
}

export const DEFAULT_TARGET: [number, number] = [8, 15];
/** Source files above which clustering runs in levels. */
export const DEFAULT_LEVEL_THRESHOLD = 400;

/**
 * How many capabilities to ask for. A system of about 60 files or more gets the default 8-15; a smaller one
 * gets fewer, or a three-file project would be split into eight "capabilities" that are one function each.
 */
export function scaledTarget(fileCount: number): [number, number] {
  const lo = Math.min(DEFAULT_TARGET[0], Math.max(1, Math.round(fileCount / 8)));
  const hi = Math.min(DEFAULT_TARGET[1], Math.max(lo, Math.ceil(fileCount / 2)));
  return [lo, hi];
}

/** The configured level threshold. The config schema passes the key through unchecked, so a value that is not a whole number of at least 1 is ignored. */
export const levelThresholdOf = (granularity?: GranularityConfig): number => {
  const configured = granularity?.levelThreshold;
  return typeof configured === 'number' && Number.isInteger(configured) && configured >= 1 ? configured : DEFAULT_LEVEL_THRESHOLD;
};

/**
 * The capability count to ask for. An explicit `granularity.target` is used as given. Up to the level threshold the
 * 8-15 rule applies; above it the count grows with the repository, one capability for every 30 to 60 files, and stays
 * within `granularity.maxCapabilities` when that is set.
 */
export function capabilityTarget(fileCount: number, granularity: GranularityConfig = {}): [number, number] {
  if (granularity.target) return granularity.target;
  if (fileCount <= levelThresholdOf(granularity)) return scaledTarget(fileCount);
  const cap = granularity.maxCapabilities ?? Number.POSITIVE_INFINITY;
  return [Math.min(Math.ceil(fileCount / 60), cap), Math.min(Math.ceil(fileCount / 30), cap)];
}

const CLUSTER_SYSTEM =
  'You are a software architect. Group a codebase into functional capabilities that each deliver user or business value, ' +
  'plus a short description of the whole system. A capability is a cohesive area of functionality (for example "Identity & Access" or ' +
  '"Training: Learner Journey"), never a single file or layer. Every source file must be owned by at least one capability. ' +
  'Use directory globs, not one entry per file, and only globs that match real files. Use a component (for example frontend and backend halves) ' +
  'only when a capability is too large to read as one spec. Do not invent functionality that the material does not support.';

async function readmeExcerpt(root: string): Promise<string> {
  for (const name of ['README.md', 'readme.md']) {
    const file = path.join(root, name);
    if (await fileExists(file)) return (await readFile(file)).slice(0, 4000);
  }
  return '';
}

/** Ask the frontier model for a capability map, retrying once when the count misses the target. */
export async function proposeSpecMap(
  config: SpecGuardConfig,
  material: string,
  target: [number, number],
  check: (map: SpecMap) => Promise<MapCheck>,
  guidance?: string,
  extra: { tally?: CallTally } = {},
): Promise<MapCheck> {
  const steer = guidance?.trim() ? `\n\nGuidance from the maintainers (follow it unless the material contradicts it):\n${guidance.trim()}` : '';
  let nudge = '';
  let last: MapCheck | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    extra.tally?.add('cluster');
    const raw = await llmGenerateObject({
      provider: config.llm.provider,
      model: config.llm.model,
      apiKeyEnv: config.llm.apiKeyEnv,
      pipeline: 'cluster',
      system: CLUSTER_SYSTEM,
      prompt: `${material}\n\nProduce between ${target[0]} and ${target[1]} capabilities.${steer}${nudge}`,
      schema: ClusterOutputSchema,
    });
    try {
      last = await check(SpecMapSchema.parse(raw));
    } catch (err) {
      // A malformed id or a duplicate is the model's slip, not a reason to abandon the run: ask once more.
      if (attempt === 1) throw err;
      nudge = `\n\nYour previous answer was rejected: ${err instanceof Error ? err.message.slice(0, 400) : String(err)}. Use lowercase kebab-case ids and give every capability a distinct id.`;
      continue;
    }
    const n = last.map.capabilities.length;
    if (n >= target[0] && n <= target[1]) return last;
    nudge = `\n\nYour previous answer had ${n} capabilities. It must have between ${target[0]} and ${target[1]}; merge or split accordingly.`;
  }
  return last as MapCheck;
}

/**
 * Group files into areas by top directory. An area with more files than `limit` is split by its next directory down,
 * so a repository whose code all sits under `src/` is still divided. With `minSize`, areas smaller than that are folded
 * together (neighbours in path order, at most `limit` files in each) into `(other)` areas; with `maxAreas`, the smallest
 * areas are merged until no more than that many remain, so the number of clustering calls stays bounded, but never into an area of more than `limit` files.
 */
export function groupAreas(rels: string[], limit: number, bounds: { minSize?: number; maxAreas?: number } = {}): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const place = (group: string[], depth: number): void => {
    const buckets = new Map<string, string[]>();
    for (const r of group) {
      const key = r.split('/').slice(0, -1).slice(0, depth).join('/') || '(root)';
      const bucket = buckets.get(key);
      if (bucket) bucket.push(r);
      else buckets.set(key, [r]);
    }
    for (const [key, members] of buckets) {
      const deeper = members.some((m) => m.split('/').length - 1 > depth);
      if (members.length > limit && deeper && key !== '(root)') place(members, depth + 1);
      else out.set(key, members);
    }
  };
  place(rels, 1);

  const minSize = bounds.minSize ?? 1;
  if (minSize > 1) {
    const small = [...out].filter(([, members]) => members.length < minSize);
    if (small.length > 1) {
      for (const [key] of small) out.delete(key);
      const pool = small.flatMap(([, members]) => members).sort();
      for (let at = 0, n = 1; at < pool.length; at += limit, n += 1) out.set(n === 1 ? '(other)' : `(other ${n})`, pool.slice(at, at + limit));
    }
  }
  const maxAreas = bounds.maxAreas ?? Number.POSITIVE_INFINITY;
  for (let n = 1; out.size > maxAreas && out.size > 1; n += 1) {
    const [a, b] = [...out].sort(([ka, ma], [kb, mb]) => ma.length - mb.length || ka.localeCompare(kb));
    // More areas are better than one area too large to cluster in one call.
    if (a![1].length + b![1].length > limit) break;
    out.delete(a![0]);
    out.delete(b![0]);
    out.set(`(merged ${n})`, [...a![1], ...b![1]].sort());
  }
  return out;
}

/** An area's share of the overall target, so the areas together land near it. */
function areaTarget(target: [number, number], areaFiles: number, allFiles: number): [number, number] {
  const hi = Math.min(areaFiles, Math.max(1, Math.ceil((target[1] * areaFiles) / allFiles)));
  const lo = Math.min(hi, Math.max(1, Math.floor((target[0] * areaFiles) / allFiles)));
  return [lo, hi];
}

interface ClusterContext {
  config: SpecGuardConfig;
  root: string;
  files: SourceFile[];
  summaries: Record<string, string>;
  tests: string[];
  docs: string[];
  readme: string;
  target: [number, number];
  guidance?: string;
  progress: DraftProgress;
  save: () => Promise<void>;
  tally: CallTally;
  log: (line: string) => void;
}

const sourceLines = (files: SourceFile[], summaries: Record<string, string>): string[] => files.map((f) => `${f.rel} — ${summaries[f.rel] ?? ''}`);

/** One call for the whole repository. */
async function clusterSingleLevel(ctx: ClusterContext): Promise<MapCheck> {
  const sourceRels = ctx.files.map((f) => f.rel);
  const material = [
    `Project README (excerpt):\n${ctx.readme}`,
    `Source files (${ctx.files.length}), one per line as "path — what it does":`,
    ...sourceLines(ctx.files, ctx.summaries),
    `\nTest files:\n${ctx.tests.slice(0, 300).join('\n')}`,
    `\nDoc files:\n${ctx.docs.join('\n')}`,
  ].join('\n');
  return proposeSpecMap(ctx.config, material, ctx.target, (map) => checkSpecMap(map, { root: ctx.root, sourceFiles: sourceRels, target: ctx.target }), ctx.guidance, { tally: ctx.tally });
}

/** Cluster each area on its own, then merge the area results into the final map with one more call. */
async function clusterLevelled(ctx: ClusterContext, threshold: number): Promise<MapCheck> {
  const byRel = new Map(ctx.files.map((f) => [f.rel, f]));
  const areas = groupAreas(ctx.files.map((f) => f.rel), threshold, { minSize: Math.max(2, Math.ceil(threshold / 40)), maxAreas: Math.max(1, 2 * ctx.target[1]) });
  ctx.log(`[info] clustering ${ctx.files.length} files in ${areas.size} area(s), then merging`);

  for (const [key, rels] of areas) {
    if (ctx.progress.areas[key]) continue;
    const areaFiles = rels.map((r) => byRel.get(r)!);
    const target = areaTarget(ctx.target, rels.length, ctx.files.length);
    const leaf = key.split('/').pop() ?? key;
    const material = [
      `Project README (excerpt):\n${ctx.readme}`,
      `Area: ${key} (${rels.length} of ${ctx.files.length} source files). This is one area of a larger system; group only the files below.`,
      `Source files, one per line as "path — what it does":`,
      ...sourceLines(areaFiles, ctx.summaries),
      `\nTest files:\n${ctx.tests.filter((t) => t.includes(leaf)).slice(0, 100).join('\n')}`,
    ].join('\n');
    const found = await proposeSpecMap(ctx.config, material, target, (map) => checkSpecMap(map, { root: ctx.root, sourceFiles: rels, target }), ctx.guidance, { tally: ctx.tally });
    ctx.progress.areas[key] = found.map;
    await ctx.save();
  }

  const sourceRels = ctx.files.map((f) => f.rel);
  const listing = [...areas.keys()].flatMap((key) => {
    const area = ctx.progress.areas[key]!;
    return area.capabilities.map((c) => `[${key}] ${c.id} — ${c.title} — globs: ${c.sources.join(', ')}`);
  });
  const material = [
    'Area results: each area of the repository below was clustered on its own. Merge them into one capability map for the whole system: ' +
      'combine capabilities from different areas that serve the same purpose, keep the others as they are, give every capability a distinct id, ' +
      'and keep every source glob (a merged capability owns the union of the globs of the capabilities it absorbs) so that every source file stays owned.',
    `Project README (excerpt):\n${ctx.readme}`,
    `Source files: ${ctx.files.length} in ${areas.size} areas.`,
    'Capabilities proposed per area, as "[area] id — title — globs: ...":',
    ...listing,
    '\nWhat each area is for:',
    ...[...areas.keys()].map((key) => `[${key}] ${ctx.progress.areas[key]!.system.problem.slice(0, 300)}`),
    `\nTest files:\n${ctx.tests.slice(0, 100).join('\n')}`,
    `\nDoc files:\n${ctx.docs.join('\n')}`,
  ].join('\n');
  return proposeSpecMap(ctx.config, material, ctx.target, (map) => checkSpecMap(map, { root: ctx.root, sourceFiles: sourceRels, target: ctx.target }), ctx.guidance, { tally: ctx.tally });
}

export async function runSpecDraft(config: SpecGuardConfig, opts: SpecDraftOpts = {}): Promise<PipelineResult> {
  const result = emptyResult('spec-draft');
  const root = rootOf(config);
  const tally = new CallTally();
  const spentBefore = readUsageLog(root).totals.estimatedUsd;
  await draft(config, opts, result, tally);
  const spent = Math.max(0, readUsageLog(root).totals.estimatedUsd - spentBefore);
  const line = `[cost] model calls: ${tally.describe()}; cost $${spent.toFixed(4)} from the usage ledger`;
  result.messages.push(line);
  opts.onLog?.(line);
  return result;
}

async function draft(config: SpecGuardConfig, opts: SpecDraftOpts, result: PipelineResult, tally: CallTally): Promise<PipelineResult> {
  const log = (line: string): void => (opts.onLog ? opts.onLog(line) : void result.messages.push(line));
  const root = rootOf(config);

  const files = await collectSourceFiles(config);
  const target = capabilityTarget(files.length, config.granularity);
  if (files.length === 0) {
    result.failed = 1;
    result.exitCode = ExitCode.ValidationFailed;
    result.messages.push('no source files matched the configured source globs');
    return result;
  }
  const sourceRels = files.map((f) => f.rel);
  const checkMap = (map: SpecMap): Promise<MapCheck> => checkSpecMap(map, { root, sourceFiles: sourceRels, target });

  // What an earlier run finished counts only for the same sources and the same steer, and not after `--restart`
  // or once that run finished everything: then this is a new draft.
  const guidance = opts.guidance?.trim() ?? '';
  const limits = fileLimits(config, log);
  const inventoryHash = await inventoryHashOf(files, limits.maxBytes);
  // The settings count too: another target, threshold, file limit or model is a different draft.
  const settings = hashValue({ target, levelThreshold: levelThresholdOf(config.granularity), maxCapabilities: config.granularity?.maxCapabilities ?? null, limits, provider: config.llm.provider, model: config.llm.model });
  const earlier = opts.restart ? null : await readProgress(root);
  const progress =
    earlier && earlier.inventoryHash === inventoryHash && earlier.guidance === guidance && earlier.settings === settings && !earlier.systemWritten
      ? earlier
      : freshProgress(inventoryHash, guidance, settings);
  const save = (): Promise<void> => writeProgress(root, progress);
  await save();

  // Specs written so far belong to one map: when the map changes (an edit before `--from-map`), they are not its specs.
  const syncMap = async (map: SpecMap): Promise<void> => {
    const mapHash = hashValue(map);
    if (progress.mapHash === mapHash) return;
    if (progress.mapHash !== '') progress.specs = [];
    progress.mapHash = mapHash;
    await save();
  };

  const summarize = async (): Promise<Record<string, string>> => {
    const done = new Set<string>();
    try {
      return await summarizeFiles(config, files, { onLog: log, tally, done });
    } finally {
      progress.summaries = [...done];
      await save();
    }
  };

  let check: MapCheck;
  const summaries = opts.fromMap ? {} : await summarize();
  if (opts.fromMap) {
    const saved = await readSpecMap(root);
    if (!saved) {
      result.failed = 1;
      result.exitCode = ExitCode.InternalError;
      result.messages.push(`no ${SPEC_MAP_JSON}; run \`specguard spec draft\` first`);
      return result;
    }
    check = await checkMap(saved);
    await syncMap(check.map);
  } else {
    const saved = progress.mapWritten ? await readSpecMap(root) : null;
    if (saved) {
      check = await checkMap(saved);
      await syncMap(check.map);
      log('[info] using the capability map an earlier run wrote for these sources');
    } else {
      const tests = await collectTestFiles(config);
      const docs = (await expandGlobs(['README.md', 'docs/**/*.md'], root)).map((a) => path.relative(root, a).split(path.sep).join('/')).slice(0, 100);
      const ctx: ClusterContext = { config, root, files, summaries, tests, docs, readme: await readmeExcerpt(root), target, guidance: opts.guidance, progress, save, tally, log };
      const threshold = levelThresholdOf(config.granularity);
      check = files.length > threshold ? await clusterLevelled(ctx, threshold) : await clusterSingleLevel(ctx);
      await writeSpecMap(root, check);
      progress.mapWritten = true;
      await syncMap(check.map);
      await save();
      log(`[info] wrote capability map: ${check.map.capabilities.length} capabilities, ${check.unowned.length} unowned file(s)`);
    }
    for (const w of check.warnings) log(`[warn] ${w}`);
    if (!opts.yes) {
      log('Review .specguard/spec-map.md, edit .specguard/spec-map.json if needed, then run `specguard spec draft --from-map`.');
      return result;
    }
  }

  const byRel = new Map<string, SourceFile>(files.map((f) => [f.rel, f]));
  const ownedBy = async (globs: string[]): Promise<SourceFile[]> => {
    const out = new Map<string, SourceFile>();
    for (const abs of await expandGlobs(globs, root)) {
      const r = path.relative(root, abs).split(path.sep).join('/');
      const hit = byRel.get(r);
      if (hit) out.set(r, hit);
    }
    return [...out.values()];
  };
  const fileSummaries = Object.keys(summaries).length > 0 ? summaries : await summarize();
  const capsDir = path.join(specsRootDir(config), 'capabilities');
  const history = opts.history ?? [];
  let awaitingAgent = false;

  for (const plan of check.map.capabilities) {
    const target = path.join(capsDir, `${plan.id}.md`);
    // A spec is not written twice: one that exists is kept, and with `--force` one this draft already wrote is kept too.
    if (opts.force ? progress.specs.includes(plan.id) : await fileExists(target)) {
      result.skipped += 1;
      result.items.push({ key: plan.id, status: 'skipped', path: target, message: opts.force ? 'already written by this run' : 'exists; use --force to overwrite' });
      continue;
    }
    try {
      const owned = await ownedBy(plan.sources);
      const synth = await synthesizeCapability(
        config,
        {
          plan,
          ownedFiles: owned,
          summaries: fileSummaries,
          testFiles: plan.tests,
          systemTitle: check.map.system.title,
        },
        tally,
      );
      const merged = mergeClaims([{ specKey: plan.id, claims: synth.requirements.map((r) => ({ text: r.text, suggestedId: r.id })) }]);
      await writeFile(target, renderCapabilitySpec(toCapabilityDoc(plan, synth, merged.claims, { kind: 'capability', parent: 'system', history })));
      result.created += 1;
      result.items.push({ key: plan.id, status: 'created', path: target });
      log(`[gen] ${plan.id} (${owned.length} files, ${merged.claims.length} requirements)`);

      const writtenIds = [plan.id];
      for (const comp of plan.components) {
        const compOwned = await ownedBy(comp.sources);
        const compSynth = await synthesizeCapability(
          config,
          {
            plan: { ...plan, id: comp.id, title: comp.title, value: comp.value, sources: comp.sources, components: [] },
            ownedFiles: compOwned,
            summaries: fileSummaries,
            testFiles: plan.tests,
            systemTitle: check.map.system.title,
          },
          tally,
        );
        const compMerged = mergeClaims([{ specKey: comp.id, claims: compSynth.requirements.map((r) => ({ text: r.text, suggestedId: r.id })) }]);
        const compFile = path.join(capsDir, plan.id, `${comp.id}.md`);
        await writeFile(
          compFile,
          renderCapabilitySpec(
            toCapabilityDoc({ id: comp.id, title: comp.title, value: comp.value, sources: comp.sources, tests: [], docs: [] }, compSynth, compMerged.claims, {
              kind: 'component',
              parent: plan.id,
              history,
            }),
          ),
        );
        result.created += 1;
        result.items.push({ key: comp.id, status: 'created', path: compFile });
        writtenIds.push(comp.id);
      }
      progress.specs.push(...writtenIds);
      await save();
    } catch (err) {
      if (err instanceof AgentWorkPendingError) {
        // The host agent has not answered for this capability yet: not a failure, carry on to request the rest.
        awaitingAgent = true;
        result.skipped += 1;
        result.items.push({ key: plan.id, status: 'skipped', message: 'waiting for the host agent' });
        continue;
      }
      result.failed += 1;
      result.items.push({ key: plan.id, status: 'failed', message: err instanceof Error ? err.message : String(err) });
      log(`[fail] ${plan.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (awaitingAgent) {
    log('[pending] some capability specs wait for the host agent; the system spec is written once all are drafted');
    result.exitCode = ExitCode.AgentWorkPending;
    return result;
  }
  await writeSystemSpec(config, check.map, { force: opts.force, history, log });
  if (result.failed > 0) result.exitCode = ExitCode.ValidationFailed;
  else {
    progress.systemWritten = true;
    await save();
  }
  return result;
}
