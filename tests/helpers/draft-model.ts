import path from 'node:path';

import { recordUsage } from '../../src/core/llm-usage.js';

/** A scripted stand-in for the model behind `llmGenerateObject`, answering `summarize`, `cluster` and `spec-draft`. */

export const synthAnswer = {
  problemAndValue: 'People get the thing done.',
  users: ['A person does the thing'],
  requirements: [{ text: 'The thing is done once' }, { text: 'A repeat is refused' }],
  scenarios: [{ name: 'Do it', steps: ['Do the thing'], expected: ['It is done'] }],
  security: 'None.',
  interfaces: 'doThing()',
  outOfScope: 'Everything else.',
};

export interface CallRecord {
  pipeline: string;
  prompt: string;
}

export interface StandIn {
  /** Make `summarize` call number `n` (1-based, counted over the stand-in's life) and every later one fail; `undefined` stops failing. */
  failSummariesFrom?: number;
  /** Fail the merge call of a levelled clustering. */
  failMerge?: boolean;
  /** Fail `spec-draft` call number `n` (1-based, counted over the stand-in's life) and every later one. */
  failSynthFrom?: number;
  /** Answer for a `spec-draft` call; defaults to {@link synthAnswer}. */
  synth?: (prompt: string) => unknown;
  /** Called with every call before it is answered. */
  onCall?: (call: CallRecord) => void;
  /** Charge each call to the usage ledger of this root, as the real LLM layer does. */
  ledgerRoot?: string;
}

const slug = (s: string): string => s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

const SYSTEM = { title: 'Fixture', problem: 'Why.', users: ['People'], value: 'Value.', nonGoals: [] as string[] };

const plan = (id: string, sources: string[]) => ({ id, title: id.toUpperCase(), value: `${id} value`, rationale: 'because', sources, tests: [] as string[], docs: [] as string[], specs: [] as string[], components: [] as never[] });

/** One capability per directory of the files the prompt lists as `path — summary`. */
function clusterAnswer(prompt: string, merge: boolean): unknown {
  if (merge) {
    const caps = [...prompt.matchAll(/^\[(.+?)\] (\S+) — .*? — globs: (.*)$/gm)].map((m) => plan(`${slug(m[1]!)}-${m[2]}`, m[3]!.split(', ')));
    return { system: SYSTEM, capabilities: caps };
  }
  const dirs = new Map<string, number>();
  for (const m of prompt.matchAll(/^(src\/\S+\.ts) — /gm)) {
    const dir = path.posix.dirname(m[1]!);
    dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
  }
  return { system: SYSTEM, capabilities: [...dirs.keys()].sort().map((d) => plan(slug(d.replace(/^src\//, '')), [`${d}/**`])) };
}

/** Install the stand-in on a mocked `llmGenerateObject`. Returns its state, which a test may change between runs. */
export function installStandIn(mocked: { mockReset(): unknown; mockImplementation(fn: (o: never) => unknown): unknown }, state: StandIn = {}): StandIn & { calls: CallRecord[]; count(pipeline: string): number; prompts(pipeline: string): string[] } {
  const calls: CallRecord[] = [];
  let summaries = 0;
  let synths = 0;
  mocked.mockReset();
  const self = Object.assign(state, {
    calls,
    count: (pipeline: string) => calls.filter((c) => c.pipeline === pipeline).length,
    prompts: (pipeline: string) => calls.filter((c) => c.pipeline === pipeline).map((c) => c.prompt),
  });
  mocked.mockImplementation((async (o: { pipeline: string; prompt: string }) => {
    const call = { pipeline: o.pipeline, prompt: o.prompt };
    calls.push(call);
    self.onCall?.(call);
    if (self.ledgerRoot) recordUsage(self.ledgerRoot, o.pipeline, 'stand-in', { calls: 1, inputTokens: 1000, outputTokens: 100, estimatedUsd: 0.01 });
    switch (o.pipeline) {
      case 'summarize':
        summaries += 1;
        if (self.failSummariesFrom !== undefined && summaries >= self.failSummariesFrom) throw new Error('rate limit');
        return { summary: o.prompt.includes('Combine') ? 'c'.repeat(500) : 'does a thing' };
      case 'cluster': {
        const merge = o.prompt.includes('Area results:');
        if (merge && self.failMerge) throw new Error('connection lost');
        return clusterAnswer(o.prompt, merge);
      }
      case 'spec-draft':
        synths += 1;
        if (self.failSynthFrom !== undefined && synths >= self.failSynthFrom) throw new Error('model unavailable');
        return self.synth ? self.synth(o.prompt) : synthAnswer;
      default:
        throw new Error(`unexpected pipeline ${o.pipeline}`);
    }
  }) as never);
  return self;
}

/** Resetting the counters between the first run and the resumption of a test. */
export function resetCounters(stand: { calls: CallRecord[] }): void {
  stand.calls.length = 0;
}
