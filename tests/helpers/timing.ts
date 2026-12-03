import { expect } from 'vitest';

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
