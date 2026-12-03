import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRefreshScheduler, DEFAULT_WATCH_EXCLUDE, enabledGlobs, isExcludedPath, mapLimit, canSkipWarm,
  REFRESH_DEBOUNCE_MS, WARM_CONCURRENCY,
} from './refresh-control.js';

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('refresh scheduler', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('220 events in 1 s cause exactly one refresh', async () => {
    const run = vi.fn(async () => {});
    const s = createRefreshScheduler(run);
    for (let i = 0; i < 220; i++) { s.request(); await vi.advanceTimersByTimeAsync(1000 / 220); }
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS + 10);
    expect(run).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it('a steady stream still refreshes about every 10 s', async () => {
    const run = vi.fn(async () => {});
    const s = createRefreshScheduler(run);
    for (let t = 0; t < 25_000; t += 500) { s.request(); await vi.advanceTimersByTimeAsync(500); }
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(run.mock.calls.length).toBeLessThanOrEqual(3);
    s.dispose();
  });

  it('events during a refresh cause exactly one more, never overlapping', async () => {
    let active = 0; let max = 0; let calls = 0;
    const gate = deferred();
    const run = vi.fn(async () => {
      calls++; active++; max = Math.max(max, active);
      if (calls === 1) await gate.promise;
      active--;
    });
    const s = createRefreshScheduler(run);
    s.request();
    await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS + 10);
    expect(run).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) { s.request(); await vi.advanceTimersByTimeAsync(100); }
    void s.runNow();
    expect(run).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS * 3);
    expect(run).toHaveBeenCalledTimes(2);
    expect(max).toBe(1);
    s.dispose();
  });

  it('a failing refresh does not stop later ones', async () => {
    const run = vi.fn(async () => { throw new Error('x'); });
    const s = createRefreshScheduler(run);
    await s.runNow();
    await s.runNow();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('watch path filter', () => {
  it('drops generated trees and user globs, keeps ordinary specs', () => {
    const ex = [...DEFAULT_WATCH_EXCLUDE, '**/build/**'];
    expect(isExcludedPath('/w/app/.claude/worktrees/t1/specs/a.md', ex)).toBe(true);
    expect(isExcludedPath('/w/app/node_modules/x/specs/a.md', ex)).toBe(true);
    expect(isExcludedPath('/w/app/.git/worktrees/specs/a.md', ex)).toBe(true);
    expect(isExcludedPath('/w/app/data/upgrade/v2/specs/a.md', ex)).toBe(true);
    expect(isExcludedPath('/w/app/build/specs/a.md', ex)).toBe(true);
    expect(isExcludedPath('/w/app/specs/capabilities/a.md', ex)).toBe(false);
    expect(isExcludedPath('/w/app/specs/node_modules_notes.md', ex)).toBe(false);
  });

  it('220 events under an excluded tree cause no refresh', () => {
    const run = vi.fn();
    for (let i = 0; i < 220; i++) {
      const f = `/w/app/.claude/worktrees/wt/specs/c${i}.md`;
      if (!isExcludedPath(f, DEFAULT_WATCH_EXCLUDE)) run();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('supports braces, ? and relative patterns; enabledGlobs keeps only true values', () => {
    expect(isExcludedPath('/a/out/specs/x.md', ['**/{out,dist}/**'])).toBe(true);
    expect(isExcludedPath('/a/tmp/specs/x.md', ['**/tm?/**'])).toBe(true);
    expect(isExcludedPath('/a/tmp/specs/x.md', ['tmp/**'])).toBe(true);
    expect(enabledGlobs({ '**/a/**': true, '**/b/**': false })).toEqual(['**/a/**']);
  });
});

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('warm-up limits', () => {
  it('runs at most WARM_CONCURRENCY at once', async () => {
    let active = 0; let max = 0;
    const out = await mapLimit(Array.from({ length: 20 }, (_, i) => i), WARM_CONCURRENCY, async (i) => {
      active++; max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      return i * 2;
    });
    expect(max).toBeLessThanOrEqual(WARM_CONCURRENCY);
    expect(max).toBeGreaterThan(1);
    expect(out[19]).toBe(38);
  });

  it('skips a recently resolved folder unless its config changed', () => {
    expect(canSkipWarm({ at: 1000, sig: 'a' }, 'a', 5000)).toBe(true);
    expect(canSkipWarm({ at: 1000, sig: 'a' }, 'b', 5000)).toBe(false);
    expect(canSkipWarm({ at: 1000, sig: 'a' }, 'a', 100_000)).toBe(false);
    expect(canSkipWarm(undefined, 'a', 5000)).toBe(false);
  });
});
