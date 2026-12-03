import { spawnSync } from 'node:child_process';
import { expect } from 'vitest';

/**
 * Judge a spawned hook against bare node start-up measured in the same test.
 * Spec: capabilities/spec-first-changes (hook-latency-*).
 *
 * The multiple and the ceilings are reviewed constants. The multiple is chosen from the
 * measurements below; the ceilings are ten times the old fixed budgets (entry and overlay
 * 1000 ms; e2e 200 ms p50, 500 ms p95), as a last backstop only.
 *
 * Measurements the multiple was chosen from (hook median / bare node median, same run):
 *   quiet machine: about 55 ms / 40 ms, a ratio near 1.4 (cold rebuild under 200 ms).
 *   loaded machine (one busy node loop per core): not measured by the builder, who could run
 *     only `npm test`; the multiple is the spec's maximum of 4 until that run is made.
 */
export const LATENCY_MULTIPLE = 4;
export const ENTRY_CEILING_MS = 5000;
export const E2E_CEILING_MS = 2000;
export const E2E_P95_CEILING_MS = 5000;

export interface Series {
  hook: number[];
  baseline: number[];
}

export interface Judgement {
  ok: boolean;
  message: string;
}

export interface JudgeOpts {
  ceilingP50Ms: number;
  /** Also judge the 95th percentile, against its own ceiling. */
  p95?: { ceilingMs: number };
}

/** One bare node start-up, timed the way `runBundle` times the hook. */
export function bareSpawnMs(env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '' }): number {
  const started = performance.now();
  spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', timeout: 20_000, env });
  return performance.now() - started;
}

/** `n` hook samples, each followed by one baseline sample, so a load change moves both series. */
export function sampleAgainstBaseline(
  n: number,
  hookMs: () => number,
  opts: { env?: NodeJS.ProcessEnv; baseline?: () => number } = {},
): Series {
  const baseline = opts.baseline ?? (() => bareSpawnMs(opts.env));
  const series: Series = { hook: [], baseline: [] };
  for (let i = 0; i < n; i += 1) {
    series.hook.push(hookMs());
    series.baseline.push(baseline());
  }
  return series;
}

/** Nearest-rank percentile: p50 of 5 is the 3rd value, of 30 the 16th; p95 of 30 the 29th. */
export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

const whole = (values: number[]): string => values.map((v) => Math.round(v)).join(', ');

export function judgeLatency(series: Series, opts: JudgeOpts): Judgement {
  const figures = [{ name: 'median', p: 50, ceiling: opts.ceilingP50Ms }, ...(opts.p95 ? [{ name: 'p95', p: 95, ceiling: opts.p95.ceilingMs }] : [])];
  const lines: string[] = [];
  let ok = true;
  for (const f of figures) {
    const hook = percentile(series.hook, f.p);
    const base = percentile(series.baseline, f.p);
    const pass = hook <= LATENCY_MULTIPLE * base && hook < f.ceiling;
    ok = ok && pass;
    lines.push(`${f.name}: hook ${Math.round(hook)} ms, baseline ${Math.round(base)} ms, allowed ${LATENCY_MULTIPLE}x baseline = ${Math.round(LATENCY_MULTIPLE * base)} ms and under ${f.ceiling} ms: ${pass ? 'ok' : 'FAILED'}`);
  }
  const message = [
    `hook latency against bare node start-up (multiple ${LATENCY_MULTIPLE}x)`,
    ...lines,
    `hook ${whole(series.hook)}`,
    `baseline ${whole(series.baseline)}`,
    `p95: hook ${Math.round(percentile(series.hook, 95))} ms, baseline ${Math.round(percentile(series.baseline, 95))} ms`,
  ].join('\n');
  return { ok, message };
}

export function expectWithinBaseline(series: Series, opts: JudgeOpts): void {
  const verdict = judgeLatency(series, opts);
  expect(verdict.ok, verdict.message).toBe(true);
}

/** The full-size run may take at most this many times the small run. */
export const RATIO_LIMIT = 20;
/** The small run counts as at least this long, so timer noise cannot fail a fast function. */
export const FLOOR_MS = 5;
/** The highest absolute ceiling a test may fall back to when the ratio is not stable. */
export const MAX_CEILING_MS = 10_000;

export type LinearGrowthOpts<T> = {
  /** Runs the function on the full-size input. Build the input outside, so only the call is timed. */
  full: () => T;
  /** Runs the same function on an input of the same shape one tenth the size. */
  small: () => unknown;
} & (
  | { ceilingMs?: undefined; ceilingReason?: undefined }
  // Fallback for a shape whose ratio is not stable: an absolute ceiling, with a reason.
  | { ceilingMs: number; ceilingReason: string }
);

const timeMs = (fn: () => unknown): [number, unknown] => {
  const start = performance.now();
  const value = fn();
  return [performance.now() - start, value];
};

/**
 * Proves linear growth by ratio instead of by a wall-clock budget: machine load slows both runs alike.
 * The small run goes first and once more as a warm-up, so the full run is not compared with a cold JIT.
 */
export function expectLinearGrowth<T>(label: string, opts: LinearGrowthOpts<T>): { result: T; smallMs: number; fullMs: number } {
  if (opts.ceilingMs !== undefined) {
    expect(opts.ceilingReason?.trim(), `${label}: a ceiling needs a reason`).toBeTruthy();
    expect(opts.ceilingMs, `${label}: ceiling must be at most ${MAX_CEILING_MS}`).toBeLessThanOrEqual(MAX_CEILING_MS);
  }
  opts.small();
  const [smallMs] = timeMs(opts.small);
  const [fullMs, result] = timeMs(opts.full);
  if (opts.ceilingMs !== undefined) {
    expect(fullMs, `${label}: ${fullMs.toFixed(1)} ms over the ${opts.ceilingMs} ms ceiling`).toBeLessThan(opts.ceilingMs);
  } else {
    const limit = RATIO_LIMIT * Math.max(smallMs, FLOOR_MS);
    expect(fullMs, `${label}: full ${fullMs.toFixed(1)} ms vs small ${smallMs.toFixed(1)} ms, over ${RATIO_LIMIT}x`).toBeLessThan(limit);
  }
  return { result: result as T, smallMs, fullMs };
}
