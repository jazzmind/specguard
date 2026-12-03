/**
 * What a `spec draft` run has finished, kept in `.specguard/cache/spec-draft-progress.json` so a run that stops
 * (a rate limit, a lost connection, a host agent that has not answered) is continued, not repeated. The file holds hashes,
 * summaries, ids and file paths, never source text, and is rewritten at the end of every step.
 *
 * Spec: specs/capabilities/spec-draft-at-scale.md
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

import { fileExists, fileSize, readFile } from './reader.js';
import { SpecMapSchema } from './spec-map.js';
import { writeFile } from './writer.js';

export const SPEC_DRAFT_PROGRESS = '.specguard/cache/spec-draft-progress.json';

const ProgressSchema = z.object({
  version: z.literal(1),
  /** Hash of the source files' paths and contents. */
  inventoryHash: z.string(),
  /** The maintainers' guidance the map was made with: a different steer is a different map. */
  guidance: z.string(),
  /** Hash of the settings that shape the draft (granularity, level threshold, file limits, provider and model): a change makes a different draft. */
  settings: z.string(),
  /** Hash of the capability map the specs were written from; empty until a map exists. A different map means the specs written so far are not its specs. */
  mapHash: z.string(),
  /** Cache keys of the summaries done. */
  summaries: z.array(z.string()),
  /** Levelled clustering: the result for each area, by area key. */
  areas: z.record(z.string(), SpecMapSchema),
  /** The capability map is in `.specguard/spec-map.json`. */
  mapWritten: z.boolean(),
  /** Ids of the capability and component specs written. */
  specs: z.array(z.string()),
  systemWritten: z.boolean(),
});

export type DraftProgress = z.infer<typeof ProgressSchema>;

export function freshProgress(inventoryHash: string, guidance: string, settings = ''): DraftProgress {
  return { version: 1, inventoryHash, guidance, settings, mapHash: '', summaries: [], areas: {}, mapWritten: false, specs: [], systemWritten: false };
}

/** A short hash of any JSON-serialisable value, for the settings and the map a run is keyed on. */
export const hashValue = (value: unknown): string => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 16);

/** Hash of what the draft is made from. A file renamed, added, removed or edited gives a different hash. */
export async function inventoryHashOf(files: Array<{ rel: string; abs: string }>, maxBytes = Number.POSITIVE_INFINITY): Promise<string> {
  const hash = createHash('sha256');
  for (const f of files) {
    // A file over the size limit is never loaded: its size stands for it, since the draft does not read it either.
    const size = await fileSize(f.abs);
    const content = size > maxBytes ? `oversize:${size}` : createHash('sha256').update(await readFile(f.abs)).digest('hex');
    hash.update(`${f.rel}\0${content}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

export async function readProgress(root: string): Promise<DraftProgress | null> {
  const file = path.join(root, SPEC_DRAFT_PROGRESS);
  if (!(await fileExists(file))) return null;
  try {
    return ProgressSchema.parse(JSON.parse(await readFile(file)));
  } catch {
    // A damaged or older file is no progress.
    return null;
  }
}

export async function writeProgress(root: string, progress: DraftProgress): Promise<void> {
  await writeFile(path.join(root, SPEC_DRAFT_PROGRESS), JSON.stringify(progress, null, 2) + '\n');
}

/** Counts the model calls a run makes, by pipeline name, for the cost line. */
export class CallTally {
  private readonly counts = new Map<string, number>();

  add(pipeline: string): void {
    this.counts.set(pipeline, (this.counts.get(pipeline) ?? 0) + 1);
  }

  /** `cluster 5, spec-draft 16, summarize 601`, by pipeline name. */
  describe(): string {
    const parts = [...this.counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, n]) => `${name} ${n}`);
    return parts.length > 0 ? parts.join(', ') : 'none';
  }
}
