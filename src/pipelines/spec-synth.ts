/**
 * Shared machinery for `spec draft` and `spec consolidate`: find the code,
 * summarise it with the fast model, and turn a capability plan into spec
 * content with structured LLM output. The markdown itself is written by
 * `core/spec-render.ts`.
 *
 * A file longer than the per-file cap is summarised by piece (see `core/source-pieces.ts`) and the piece summaries are
 * composed into one file summary, so nothing past the cap goes unread.
 *
 * Spec: specs/capabilities/spec-authoring.md, specs/capabilities/spec-draft-at-scale.md
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

import { AgentWorkPendingError, pendingThisRun } from '../core/agent-work.js';
import { llmGenerateObject, resolveTargets, usesHostAgent } from '../core/llm.js';
import { fileExists, fileSize, readFile } from '../core/reader.js';
import { splitIntoPieces, skipReason, oversizeReason, MAX_FILE_CHARS, MAX_FILE_BYTES, MAX_FILE_BYTES_CEILING, MAX_PIECES_CEILING, MAX_PIECES_PER_FILE, type SourcePiece } from '../core/source-pieces.js';
import type { CallTally } from '../core/spec-draft-progress.js';
import { expandAppGlobs } from '../core/spec-key.js';
import type { CapabilityPlanT } from '../core/spec-map.js';
import type { CapabilityDoc, RenderedRequirement } from '../core/spec-render.js';
import type { SpecGuardConfig } from '../core/types.js';
import { writeFile } from '../core/writer.js';

const KEY_FILE_BUDGET = 20_000;
/** The most an outline of a long file may take of the key-file budget. */
const OUTLINE_MAX_CHARS = 8_000;
const SUMMARY_MAX_CHARS = 240;
export const SUMMARY_CACHE = '.specguard/cache/summaries.json';

export function rootOf(config: SpecGuardConfig): string {
  return config.rootDir ?? process.cwd();
}

export interface SourceFile {
  rel: string;
  abs: string;
}

const rel = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join('/');

/** Source files of every app, repo-relative, without the `tests` group and without `exclude` matches. */
export async function collectSourceFiles(config: SpecGuardConfig): Promise<SourceFile[]> {
  const root = rootOf(config);
  const out = new Map<string, SourceFile>();
  for (const app of config.apps) {
    const patterns: string[] = [];
    for (const [name, group] of Object.entries(app.sources)) {
      if (name === 'tests') continue;
      if (Array.isArray(group)) patterns.push(...group);
    }
    const files = await expandAppGlobs(config, app, patterns, () => undefined);
    const excluded = new Set(app.exclude?.length ? await expandAppGlobs(config, app, app.exclude, () => undefined) : []);
    for (const abs of files) if (!excluded.has(abs)) out.set(abs, { rel: rel(root, abs), abs });
  }
  return [...out.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Test files named by any app's `tests` group or `extraTestSources`. */
export async function collectTestFiles(config: SpecGuardConfig): Promise<string[]> {
  const root = rootOf(config);
  const out = new Set<string>();
  for (const app of config.apps) {
    const patterns = [...(app.sources.tests ?? []), ...(app.extraTestSources ?? [])];
    for (const abs of await expandAppGlobs(config, app, patterns, () => undefined)) out.add(rel(root, abs));
  }
  return [...out].sort();
}

const SummaryText = z.string().describe(`One or two sentences, at most ${SUMMARY_MAX_CHARS} characters: what user-visible or business functionality this file provides.`);

const hashOf = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

const clamp = (s: string): string => (s.length > SUMMARY_MAX_CHARS ? `${s.slice(0, SUMMARY_MAX_CHARS - 1)}…` : s);

/** Host agent batches: how many files and how many characters of source one request carries. */
const HOST_BATCH_FILES = 25;
const HOST_BATCH_CHARS = 120_000;

const BatchSummarySchema = z.object({
  summaries: z.array(z.object({ path: z.string().describe('The file path exactly as given.'), summary: SummaryText })),
});

const SummarySchema = z.object({
  summary: SummaryText,
});

/** Bump when SUMMARY_SYSTEM changes, so cached summaries are rewritten. */
const SUMMARY_PROMPT_VERSION = 's2';

const SUMMARY_SYSTEM =
  'You summarise one source file for a system-design review, or one part of a long file, or the part summaries of a long file to be combined into one. ' +
  'Say what functionality it provides to users or other parts of the system, ' +
  'not how it is implemented. Do not invent behaviour that is not in the file.';

/**
 * The configured limits on what one file may send: its size in bytes, and how many pieces of it are summarised.
 * A value above the hard ceiling (5,000,000 bytes, 200 pieces) is lowered to it, with a warning when `warn` is given.
 */
export function fileLimits(config: SpecGuardConfig, warn?: (line: string) => void): { maxBytes: number; maxPieces: number } {
  const limit = (name: 'maxFileBytes' | 'maxPiecesPerFile', fallback: number, ceiling: number): number => {
    const n = config.granularity?.[name];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return fallback;
    if (n > ceiling) {
      warn?.(`[warn] granularity.${name} ${n} is above the ceiling of ${ceiling}; using ${ceiling}`);
      return ceiling;
    }
    return n;
  };
  return { maxBytes: limit('maxFileBytes', MAX_FILE_BYTES, MAX_FILE_BYTES_CEILING), maxPieces: limit('maxPiecesPerFile', MAX_PIECES_PER_FILE, MAX_PIECES_CEILING) };
}

/** What a cached summary is valid for: the prompt and the model that wrote it. */
export function summaryStamp(config: SpecGuardConfig): string {
  const target = resolveTargets({ provider: config.llm.provider, model: config.llm.model, apiKeyEnv: config.llm.apiKeyEnv, pipeline: 'summarize' })[0];
  return `${SUMMARY_PROMPT_VERSION}|${target?.model ?? config.llm.model}`;
}

/** The cache key of one piece of source: its content with the prompt version and model. */
export const pieceKey = (stamp: string, text: string): string => hashOf(`${stamp}\n${text}`);

interface SummaryCacheFile {
  version: 2;
  /** Summary by key: a piece's content hash with the stamp, or a composition of piece keys. */
  summaries: Record<string, string>;
}

/** The piece-aware summary cache; a missing, damaged or older file is an empty cache. */
export async function readSummaryCache(root: string): Promise<Record<string, string>> {
  const file = path.join(root, SUMMARY_CACHE);
  if (!(await fileExists(file))) return {};
  try {
    const parsed = JSON.parse(await readFile(file)) as Partial<SummaryCacheFile>;
    return parsed.version === 2 && parsed.summaries ? parsed.summaries : {};
  } catch {
    return {};
  }
}

/** One request for a summary: a whole small file, one piece of a long file, or the composition of a long file's pieces. */
interface Unit {
  /** The path (or `path#part`) the answer is filed under. */
  id: string;
  key: string;
  /** What the host agent sees under the id when units go in one batch. */
  body: string;
  /** The whole prompt when the unit goes alone. */
  prompt: string;
}

interface UnitContext {
  host: boolean;
  concurrency: number;
  tally?: CallTally;
  done?: Set<string>;
  /** Summaries paid for so far, kept here so a failed call does not hide the ones that succeeded. */
  fresh: number;
}

/** Summarise the units that are not in the cache, in place in `cache`. Returns the summaries by unit id. */
async function summarizeUnits(
  config: SpecGuardConfig,
  units: Unit[],
  cache: Record<string, string>,
  ctx: UnitContext,
): Promise<{ out: Map<string, string>; waiting: boolean }> {
  const out = new Map<string, string>();
  const todo: Unit[] = [];
  for (const u of units) {
    const hit = cache[u.key];
    if (hit === undefined) todo.push(u);
    else {
      out.set(u.id, hit);
      ctx.done?.add(u.key);
    }
  }
  let waiting = false;
  const keep = (u: Unit, summary: string): void => {
    const text = clamp(summary);
    cache[u.key] = text;
    out.set(u.id, text);
    ctx.done?.add(u.key);
    ctx.fresh += 1;
  };
  const call = { provider: config.llm.provider, model: config.llm.model, apiKeyEnv: config.llm.apiKeyEnv, pipeline: 'summarize' };

  if (ctx.host) {
    // The host agent answers whole batches: a request per file would be hundreds of tiny tasks.
    for (let at = 0; at < todo.length; ) {
      const batch: Unit[] = [];
      let chars = 0;
      while (at < todo.length && batch.length < HOST_BATCH_FILES && (batch.length === 0 || chars + todo[at]!.body.length <= HOST_BATCH_CHARS)) {
        batch.push(todo[at]!);
        chars += todo[at]!.body.length;
        at += 1;
      }
      try {
        ctx.tally?.add('summarize');
        const res = await llmGenerateObject({
          ...call,
          system: SUMMARY_SYSTEM,
          prompt:
            `Summarise each of the ${batch.length} files below. Answer with one entry per file, using the exact path shown.\n\n` +
            batch.map((b) => `=== FILE: ${b.id}\n${b.body}\n=== END FILE`).join('\n\n'),
          schema: BatchSummarySchema,
        });
        const byPath = new Map(res.summaries.map((e) => [e.path, e.summary]));
        for (const b of batch) {
          const summary = byPath.get(b.id);
          if (summary) keep(b, summary);
        }
      } catch (err) {
        if (err instanceof AgentWorkPendingError) {
          waiting = true;
          continue;
        }
        throw err;
      }
    }
    return { out, waiting };
  }

  const queue = [...todo];
  let failure: unknown;
  const worker = async (): Promise<void> => {
    for (let u = queue.shift(); u && failure === undefined; u = queue.shift()) {
      try {
        ctx.tally?.add('summarize');
        const res = await llmGenerateObject({ ...call, system: SUMMARY_SYSTEM, prompt: u.prompt, schema: SummarySchema });
        keep(u, res.summary);
      } catch (err) {
        failure ??= err;
      }
    }
  };
  // Every worker finishes its call before this returns, so what was paid for is in the cache whether or not a call failed.
  await Promise.all(Array.from({ length: Math.min(ctx.concurrency, todo.length || 1) }, worker));
  if (failure !== undefined) throw failure;
  return { out, waiting };
}

/**
 * One-line summaries per file from the fast model, cached by content hash so unchanged files cost nothing on the next
 * run. A file over the per-file cap is summarised piece by piece and the piece summaries composed in one more call;
 * when one piece changes only that piece and the composition are summarised again.
 */
export async function summarizeFiles(
  config: SpecGuardConfig,
  files: SourceFile[],
  opts: { concurrency?: number; onLog?: (line: string) => void; tally?: CallTally; done?: Set<string> } = {},
): Promise<Record<string, string>> {
  const root = rootOf(config);
  const cache = await readSummaryCache(root);
  const stamp = summaryStamp(config);
  const summaryTarget = resolveTargets({ provider: config.llm.provider, model: config.llm.model, apiKeyEnv: config.llm.apiKeyEnv, pipeline: 'summarize' })[0];
  const ctx: UnitContext = { host: Boolean(summaryTarget && usesHostAgent(summaryTarget)), concurrency: opts.concurrency ?? 6, tally: opts.tally, done: opts.done, fresh: 0 };

  const pieceUnits: Unit[] = [];
  const composed: Array<{ file: SourceFile; pieces: SourcePiece[]; ids: string[]; keys: string[]; omitted: number }> = [];
  const single = new Map<string, string>();
  const limits = fileLimits(config, opts.onLog);
  for (const file of files) {
    // The size is checked before the file is read, so a huge file is never loaded.
    const tooBig = oversizeReason(await fileSize(file.abs), limits.maxBytes);
    const text = tooBig ? '' : await readFile(file.abs);
    const skipped = tooBig ?? skipReason(text, limits.maxBytes);
    if (skipped) {
      opts.onLog?.(`[skip] ${file.rel}: ${skipped}; not summarised`);
      continue;
    }
    const all = splitIntoPieces(file.rel, text);
    const pieces = all.slice(0, limits.maxPieces);
    const omitted = all.length - pieces.length;
    if (omitted > 0) opts.onLog?.(`[warn] ${file.rel}: ${all.length} parts; only the first ${pieces.length} are summarised`);
    if (all.length === 1) {
      pieceUnits.push({ id: file.rel, key: pieceKey(stamp, text), body: text, prompt: `File: ${file.rel}\n\n--- SOURCE START ---\n${text}\n--- SOURCE END ---` });
      single.set(file.rel, file.rel);
      continue;
    }
    const ids = pieces.map((p) => `${file.rel}#${p.index + 1}`);
    const keys = pieces.map((p) => pieceKey(stamp, p.text));
    pieces.forEach((p, i) =>
      pieceUnits.push({
        id: ids[i]!,
        key: keys[i]!,
        body: p.text,
        prompt: `File: ${file.rel} (part ${p.index + 1} of ${all.length}, from line ${p.startLine})\n\n--- SOURCE START ---\n${p.text}\n--- SOURCE END ---`,
      }),
    );
    composed.push({ file, pieces, ids, keys, omitted });
  }

  const out: Record<string, string> = {};
  try {
    const first = await summarizeUnits(config, pieceUnits, cache, ctx);
    for (const id of single.keys()) {
      const summary = first.out.get(id);
      if (summary !== undefined) out[id] = summary;
    }
    if (first.waiting) throw new AgentWorkPendingError(pendingThisRun());

    const composeUnits: Unit[] = [];
    for (const c of composed) {
      const parts = c.pieces.map((p, i) => `${i + 1}. ${p.signature}: ${first.out.get(c.ids[i]!) ?? ''}`).join('\n');
      const more = c.omitted > 0 ? ` Only its first ${c.pieces.length} parts of ${c.pieces.length + c.omitted} were read.` : '';
      const body = `This file is long, so it was summarised in ${c.pieces.length} parts.${more} Combine the part summaries below into one summary of the whole file.\n\n${parts}`;
      composeUnits.push({ id: c.file.rel, key: hashOf(`${stamp}|compose\n${c.keys.join(',')}`), body, prompt: `File: ${c.file.rel}\n\n${body}` });
    }
    const second = await summarizeUnits(config, composeUnits, cache, ctx);
    for (const u of composeUnits) {
      const summary = second.out.get(u.id);
      if (summary === undefined) continue;
      const omitted = composed.find((c) => c.file.rel === u.id)?.omitted ?? 0;
      // The note is added after caching, so it never makes the summary longer than the cap in the cache.
      out[u.id] = omitted > 0 ? `${summary} [partial: ${omitted} later part(s) of this long file were not read]` : summary;
    }
    if (second.waiting) throw new AgentWorkPendingError(pendingThisRun());
  } finally {
    // Paid-for summaries are kept even when a later call fails, so the retry only pays for what is missing.
    if (ctx.fresh > 0) {
      const file: SummaryCacheFile = { version: 2, summaries: cache };
      await writeFile(path.join(root, SUMMARY_CACHE), JSON.stringify(file, null, 2) + '\n');
      opts.onLog?.(`[info] summarised ${ctx.fresh} piece(s) from ${files.length} file(s), the rest from cache`);
    }
  }
  return out;
}

/**
 * An outline of a file too long to show: one line per piece with where it starts, its declaration and its summary.
 * Stands in for the file's first characters, which would leave out everything past them.
 */
export function renderOutline(size: number, pieces: SourcePiece[], summaries: Record<string, string>, stamp: string, totalParts = pieces.length): string {
  const lines: string[] = [
    totalParts > pieces.length
      ? `(outline of the first ${pieces.length} of ${totalParts} parts of a file of ${size} characters; the later parts are not shown)`
      : `(outline of ${pieces.length} parts of a file of ${size} characters)`,
  ];
  let used = lines[0]!.length;
  for (const [i, p] of pieces.entries()) {
    const summary = summaries[pieceKey(stamp, p.text)];
    const line = `L${p.startLine} ${p.signature}${summary ? ` — ${summary}` : ''}`;
    if (used + line.length + 1 > OUTLINE_MAX_CHARS) {
      lines.push(`… and ${pieces.length - i} more parts`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Files to show the model in full: interface-like files first (routes, handlers,
 * index/entry files), then the smallest, until the character budget is spent.
 * `sizes` is how many characters each file takes when shown: its outline, for a file over the cap.
 */
export function pickKeyFiles(files: SourceFile[], sizes: Record<string, number>, budget = KEY_FILE_BUDGET): SourceFile[] {
  const interfaceLike = (f: SourceFile): number => (/(^|\/)(route|page|api|handler|controller|cli|index|server)[./]|\/api\//i.test(f.rel) ? 0 : 1);
  const ordered = [...files].sort((a, b) => interfaceLike(a) - interfaceLike(b) || (sizes[a.rel] ?? 0) - (sizes[b.rel] ?? 0));
  const picked: SourceFile[] = [];
  let used = 0;
  for (const f of ordered) {
    const size = Math.min(sizes[f.rel] ?? 0, MAX_FILE_CHARS);
    if (used + size > budget && picked.length > 0) continue;
    picked.push(f);
    used += size;
  }
  return picked;
}

const Scenario = z.object({ name: z.string(), steps: z.array(z.string()).min(1), expected: z.array(z.string()).min(1) });

export const SynthSchema = z.object({
  problemAndValue: z.string().describe('1-3 short paragraphs: why this capability exists, who is hurt without it, the value it creates.'),
  users: z.array(z.string()).describe('3-6 short user journeys, each one sentence.'),
  requirements: z
    .array(
      z.object({
        id: z.string().optional().describe('A short kebab-case id of 2 to 5 words naming the behaviour, such as "acknowledgement-is-recorded-once".'),
        text: z.string().describe('A testable, functional requirement about behaviour a user or system can rely on.'),
        replaces: z.array(z.string()).optional().describe('Consolidate only: ids like "<specKey>#<claimId>" of the old claims this requirement absorbs.'),
      }),
    )
    .min(1),
  scenarios: z.array(Scenario).min(1).describe('4-8 user-level flows.'),
  security: z.string().describe('Data touched, trust boundaries, abuse cases. Empty if truly none.'),
  interfaces: z.string().describe('Routes, APIs, commands, events and files the capability exposes.'),
  outOfScope: z.string().describe('Explicit non-goals.'),
});
export type Synth = z.infer<typeof SynthSchema>;

const SYNTH_SYSTEM =
  'You write ONE functional capability spec for a software system, in terms of user and business value. ' +
  'Requirements describe behaviour a user or integrating system can observe, not files, functions or data shapes: do not state counts of constants, internal object fields or component names unless they are part of a published interface. ' +
  'Merge fine-grained details into functional statements, but keep important edge cases and rules (limits, status codes, who may do what). One sentence or two per requirement, not a paragraph. ' +
  'Only describe behaviour that is supported by the material you are given. Do not invent features. ' +
  'Aim for 10-20 requirements and 4-8 scenarios.';

export interface SynthesizeInput {
  plan: CapabilityPlanT;
  ownedFiles: SourceFile[];
  summaries: Record<string, string>;
  testFiles: string[];
  /** Consolidate: the v1 spec bodies this capability absorbs, with claim anchors. */
  v1Material?: string;
  systemTitle: string;
}

export async function synthesizeCapability(config: SpecGuardConfig, input: SynthesizeInput, tally?: CallTally): Promise<Synth> {
  // A file over the cap is shown as an outline of its pieces; every other file is shown as it is.
  const shown: Record<string, string> = {};
  const sizes: Record<string, number> = {};
  let cache: Record<string, string> | undefined;
  const stamp = summaryStamp(config);
  for (const f of input.ownedFiles) {
    const limits = fileLimits(config);
    const tooBig = oversizeReason(await fileSize(f.abs), limits.maxBytes);
    const text = tooBig ? '' : await readFile(f.abs);
    const skipped = tooBig ?? skipReason(text, limits.maxBytes);
    if (skipped) {
      shown[f.rel] = `(not shown: ${skipped})`;
    } else if (text.length > MAX_FILE_CHARS) {
      cache ??= await readSummaryCache(rootOf(config));
      const all = splitIntoPieces(f.rel, text);
      shown[f.rel] = renderOutline(text.length, all.slice(0, limits.maxPieces), cache, stamp, all.length);
    } else shown[f.rel] = text;
    sizes[f.rel] = shown[f.rel]!.length;
  }
  const key = pickKeyFiles(input.ownedFiles, sizes);
  const keyBlocks: string[] = key.map((f) => `### ${f.rel}\n${shown[f.rel]}`);

  const prompt = [
    `System: ${input.systemTitle}`,
    `Capability: ${input.plan.title} (${input.plan.id})`,
    `Value: ${input.plan.value}`,
    input.plan.rationale ? `Why it is a capability: ${input.plan.rationale}` : '',
    '',
    `Files it owns (${input.ownedFiles.length}):`,
    ...input.ownedFiles.map((f) => `- ${f.rel} — ${input.summaries[f.rel] ?? ''}`),
    '',
    input.testFiles.length > 0 ? `Tests that cover it:\n${input.testFiles.map((t) => `- ${t}`).join('\n')}\n` : '',
    input.v1Material
      ? `Existing fine-grained specs to consolidate. Cover their requirements functionally and list the old claim ids each requirement absorbs in "replaces" ("<specKey>#<claimId>"; unanchored bullets are "<specKey>#c<N>" counting from 1):\n${input.v1Material}\n`
      : '',
    key.length > 0 ? `Key source files:\n${keyBlocks.join('\n\n')}` : '',
  ]
    .filter((s) => s !== '')
    .join('\n');

  tally?.add('spec-draft');
  return llmGenerateObject({
    provider: config.llm.provider,
    model: config.llm.model,
    apiKeyEnv: config.llm.apiKeyEnv,
    pipeline: 'spec-draft',
    system: SYNTH_SYSTEM,
    prompt,
    schema: SynthSchema,
  });
}

/** Assemble the final capability document from a plan and the synthesised content. */
export function toCapabilityDoc(
  plan: { id: string; title: string; value: string; sources: string[]; tests: string[]; docs: string[] },
  synth: Synth,
  requirements: RenderedRequirement[],
  extra: { kind: 'capability' | 'component'; parent: string; history: string[]; status?: string },
): CapabilityDoc {
  return {
    id: plan.id,
    kind: extra.kind,
    title: plan.title,
    parent: extra.parent,
    value: plan.value,
    status: extra.status ?? 'active',
    sources: plan.sources,
    tests: plan.tests,
    docs: plan.docs,
    history: extra.history,
    problemAndValue: synth.problemAndValue,
    users: synth.users,
    requirements,
    scenarios: synth.scenarios,
    security: synth.security,
    interfaces: synth.interfaces,
    outOfScope: synth.outOfScope,
  };
}
