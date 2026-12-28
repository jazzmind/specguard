import { spawnSync } from 'node:child_process';
import { expect } from 'vitest';

/**
 * Judge a spawned hook against bare node start-up measured in the same test.
 * Spec: capabilities/spec-first-changes (hook-latency-*).
 *
 * The multiple, the absolute margin and the ceilings are reviewed constants. The ceilings are the old
 * fixed budgets scaled up as a last backstop only: five times for the entry and overlay tests (1000 ms to
 * 5000 ms), ten times for the e2e test (200 ms p50 to 2000 ms, 500 ms p95 to 5000 ms).
 *
 * Measurements the multiple was chosen from (hook median / bare node median, same run), made by the reviewer:
 *   quiet machine: ratios of 1.8 to 2.0 (the builder saw about 55 ms / 40 ms, near 1.4; cold rebuild under 200 ms).
 *   loaded machine (18 busy node loops): ratios of 1.8 to 2.1.
 * A multiple of 3 leaves room above the measured ratios, and is applied to the medians. MARGIN_MS is applied to the
 * fastest sample of each series (min hook - min baseline), the sample load affects least: load scales the hook and bare
 * node start-up together (the hook takes about 2x as long), so a margin on medians would fail an unchanged hook once
 * the baseline passes about 100 ms. On a quiet machine the hook already sits 30 to 35 ms above the baseline, so the
 * margin catches a regression of more than roughly MARGIN_MS minus that gap.
 */
export const LATENCY_MULTIPLE = 3;
export const MARGIN_MS = 100;
/**
 * Floor under the multiple. On a quiet CI runner bare node starts in about 20 ms, so a fixed hook overhead of
 * 45 to 50 ms already exceeds 3x (70 ms hook against a 64 ms limit, p95 82 against 75). The allowance is the larger
 * of the multiple and the baseline plus this slack; a loaded machine still scales with the multiple.
 */
export const SLACK_MS = 75;
const allowedMs = (base: number): number => Math.max(LATENCY_MULTIPLE * base, base + SLACK_MS);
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
    const pass = hook <= allowedMs(base) && hook < f.ceiling && (f.p !== 50 || Math.min(...series.hook) - Math.min(...series.baseline) <= MARGIN_MS);
    ok = ok && pass;
    lines.push(`${f.name}: hook ${Math.round(hook)} ms, baseline ${Math.round(base)} ms, allowed max(${LATENCY_MULTIPLE}x baseline, baseline + ${SLACK_MS} ms) = ${Math.round(allowedMs(base))} ms${f.p === 50 ? `, fastest sample within ${MARGIN_MS} ms of baseline's` : ''} and under ${f.ceiling} ms: ${pass ? 'ok' : 'FAILED'}`);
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
