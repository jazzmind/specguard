import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  runAutoDocsBurst, AUTO_DOCS_MAX_SPECS, killProcessTree, attachFilteredWatcher, clearGlobCache, createBurstCollector, createWarmer, armChildTimeout,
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
    // Events every 500 ms for 25 s: runs at about 10 s and 20 s, then the trailing run once events stop.
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS + 10);
    expect(run).toHaveBeenCalledTimes(3);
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

  it('220 events under an excluded tree cause no refresh through the real wiring', () => {
    const handlers: Record<string, (u: { fsPath: string }) => void> = {};
    const fake = {
      onDidCreate: (l: (u: { fsPath: string }) => void) => { handlers.create = l; },
      onDidChange: (l: (u: { fsPath: string }) => void) => { handlers.change = l; },
      onDidDelete: (l: (u: { fsPath: string }) => void) => { handlers.delete = l; },
    };
    const run = vi.fn();
    attachFilteredWatcher(fake, (p) => isExcludedPath(p, DEFAULT_WATCH_EXCLUDE), run);
    for (let i = 0; i < 220; i++) handlers.create!({ fsPath: `/w/app/.claude/worktrees/wt/specs/c${i}.md` });
    handlers.change!({ fsPath: '/w/app/.claude/worktrees/wt/specs/c1.md' });
    handlers.delete!({ fsPath: '/w/app/node_modules/p/specs/x.md' });
    expect(run).not.toHaveBeenCalled();
    handlers.change!({ fsPath: '/w/app/specs/a.md' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('skips a bad pattern and warns once; caches compiled patterns', () => {
    clearGlobCache();
    const bad = vi.fn();
    expect(isExcludedPath('/a/b.md', ['{unclosed', '**/b.md'], { onBadPattern: bad })).toBe(true);
    isExcludedPath('/a/c.md', ['{unclosed'], { onBadPattern: bad });
    expect(bad).toHaveBeenCalledTimes(1);
  });

  it('bounds backtracking on a pathological pattern', () => {
    const path = '/' + Array.from({ length: 30 }, () => 'a').join('/') + '/zzzz/' + 'a/'.repeat(40);
    const t0 = Date.now();
    for (let i = 0; i < 50; i++) isExcludedPath(path, ['**/a/**/a/**/a/**/a/**/a/**/b'], {});
    expect(Date.now() - t0).toBeLessThan(500);
    expect(isExcludedPath('/x/a/q/a/q/a/q/a/q/a/q/b', ['**/a/**/a/**/a/**/a/**/a/**/b'])).toBe(true);
  });

  it('matches case-insensitively when asked, and a class never matches a slash', () => {
    expect(isExcludedPath('/W/Node_Modules/x.md', ['**/node_modules/**'], { caseInsensitive: true })).toBe(true);
    expect(isExcludedPath('/W/Node_Modules/x.md', ['**/node_modules/**'], { caseInsensitive: false })).toBe(false);
    expect(isExcludedPath('/a/b/c.md', ['/a[/]b/c.md'])).toBe(false);
    expect(isExcludedPath('/a/xb/c.md', ['/a/[xy]b/c.md'])).toBe(true);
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

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('warmer', () => {
  const mk = (over: Partial<Parameters<typeof createWarmer>[0]> = {}) => {
    let t = 1000; let sig = 'a'; let active = 0; let max = 0;
    const resolve = vi.fn(async () => { active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 1)); active--; });
    const w = createWarmer({ resolve, signature: () => sig, now: () => t, ...over });
    return { w, resolve, tick: (ms: number) => { t += ms; }, setSig: (s: string) => { sig = s; }, max: () => max };
  };

  it('skips a fresh folder, re-resolves when its signature changes, after the window, or when forced', async () => {
    const m = mk();
    await m.w.warm(['/f']);
    await m.w.warm(['/f']);
    expect(m.resolve).toHaveBeenCalledTimes(1);
    m.setSig('b');
    await m.w.warm(['/f']);
    expect(m.resolve).toHaveBeenCalledTimes(2);
    await m.w.warm(['/f'], { force: true });
    expect(m.resolve).toHaveBeenCalledTimes(3);
    m.tick(60_000);
    await m.w.warm(['/f']);
    expect(m.resolve).toHaveBeenCalledTimes(4);
  });

  it('shares the in-flight resolve and records the entry only after it finishes', async () => {
    const m = mk();
    const a = m.w.warm(['/f']);
    const b = m.w.warm(['/f']);
    await Promise.all([a, b]);
    expect(m.resolve).toHaveBeenCalledTimes(1);
  });

  it('does not record a failed resolve as fresh', async () => {
    const resolve = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue(undefined);
    const w = createWarmer({ resolve, signature: () => 's', now: () => 0 });
    await expect(w.warm(['/f'])).rejects.toThrow('x');
    await w.warm(['/f']);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('keeps to the concurrency limit', async () => {
    const m = mk();
    await m.w.warm(Array.from({ length: 12 }, (_, i) => `/f${i}`));
    expect(m.max()).toBeLessThanOrEqual(WARM_CONCURRENCY);
  });
});

describe('mapLimit failure', () => {
  it('starts no new item after the first rejection', async () => {
    let started = 0;
    await expect(mapLimit(Array.from({ length: 20 }, (_, i) => i), 2, async (i) => { started++; await new Promise((r) => setTimeout(r, 1)); if (i === 1) throw new Error('boom'); })).rejects.toThrow('boom');
    expect(started).toBeLessThan(6);
  });
});

describe('child timeout', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('kills a hung child (TERM then KILL) and reports the timeout; disarm cancels', () => {
    const kill = vi.fn();
    const onTimeout = vi.fn();
    armChildTimeout({ kill }, 1000, onTimeout, 500);
    vi.advanceTimersByTime(1000);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(onTimeout).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    const k2 = vi.fn();
    const disarm = armChildTimeout({ kill: k2 }, 1000, onTimeout);
    disarm();
    vi.advanceTimersByTime(5000);
    expect(k2).not.toHaveBeenCalled();
  });
});

describe('burst collector', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('220 files in a burst cause one run with all of them', async () => {
    const run = vi.fn(async (_items: string[]) => {});
    const b = createBurstCollector<string>(run, { debounceMs: 3000 });
    for (let i = 0; i < 220; i++) { b.add(`s${i}`); await vi.advanceTimersByTimeAsync(4); }
    await vi.advanceTimersByTimeAsync(3100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toHaveLength(220);
    b.dispose();
  });
});

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('auto-docs burst', () => {
  const mk = (codes: (args: string[]) => number = () => 0) => {
    const calls: string[][] = []; const logs: Array<[string, string]> = []; const notes: string[] = [];
    let active = 0; let max = 0;
    const deps = {
      runCli: async (args: string[]) => { calls.push(args); active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 1)); active--; return codes(args); },
      log: (s: string, m: string) => { logs.push([s, m]); },
      notify: (m: string) => { notes.push(m); },
    };
    return { deps, calls, logs, notes, max: () => max };
  };
  const specs = (n: number) => Array.from({ length: n }, (_, i) => `specs/capabilities/c${i}.md`);

  it('2 specs run `docs --spec <key>` twice, at most 2 at once, and log pass', async () => {
    const m = mk();
    await runAutoDocsBurst(specs(2), m.deps);
    expect(m.calls).toEqual([['docs', '--spec', 'capabilities/c0'], ['docs', '--spec', 'capabilities/c1']]);
    expect(m.logs).toEqual([['pass', 'auto-generated for 2 specs']]);
  });

  it('never runs a bare `docs` and keeps to the concurrency limit', async () => {
    const m = mk();
    await runAutoDocsBurst(specs(AUTO_DOCS_MAX_SPECS), m.deps);
    expect(m.calls.every((c) => c[1] === '--spec')).toBe(true);
    expect(m.max()).toBeLessThanOrEqual(2);
  });

  it('30 specs are skipped with a notice that suggests --all', async () => {
    const m = mk();
    await runAutoDocsBurst(specs(30), m.deps);
    expect(m.calls).toHaveLength(0);
    expect(m.notes[0]).toContain('docs --all');
    expect(m.logs[0]![0]).toBe('info');
  });

  it('a non-zero exit logs fail with the count, never pass', async () => {
    const m = mk((a) => (a[2] === 'capabilities/c1' ? 1 : 0));
    await runAutoDocsBurst(specs(3), m.deps);
    expect(m.logs).toEqual([['fail', 'auto-docs failed for 1 of 3 specs']]);
  });
});

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('warmer signature race', () => {
  it('a signature change during a resolve, or a force, chains a new resolve instead of joining', async () => {
    let sig = 'a';
    const gate: Array<() => void> = [];
    const resolve = vi.fn(() => new Promise<void>((r) => { gate.push(r); }));
    const w = createWarmer({ resolve, signature: () => sig, now: () => 0 });
    const first = w.warm(['/f']);
    await Promise.resolve();
    expect(resolve).toHaveBeenCalledTimes(1);
    const same = w.warm(['/f']);            // same signature: joins
    await Promise.resolve();
    expect(resolve).toHaveBeenCalledTimes(1);
    sig = 'b';
    const changed = w.warm(['/f']);         // changed: chained after the first
    gate[0]!(); await first; await same;
    await new Promise((r) => setTimeout(r, 0));
    expect(resolve).toHaveBeenCalledTimes(2);
    gate[1]!(); await changed;
    const forced = w.warm(['/f'], { force: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(resolve).toHaveBeenCalledTimes(3);
    gate[2]!(); await forced;
    // the entry holds the signature taken before the resolve, so an unchanged signature now skips
    await w.warm(['/f']);
    expect(resolve).toHaveBeenCalledTimes(3);
  });
});

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe('matcher bounds', () => {
  it('matches a long path in full, and a many-star segment in bounded time', () => {
    const deep = '/' + 'd/'.repeat(800) + 'specs/x.md';
    expect(deep.length).toBeGreaterThan(1024);
    expect(isExcludedPath('/specs/' + 'd/'.repeat(800) + 'node_modules/x.md', ['**/node_modules/**'])).toBe(true);
    expect(isExcludedPath(deep, ['/d/**/specs/*.md'])).toBe(true);
    const seg = 'a'.repeat(100);
    const t0 = Date.now();
    for (let i = 0; i < 200; i++) isExcludedPath(`/w/${seg}/specs/x.md`, ['**/*a*a*a*a*a*a*b/**']);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(isExcludedPath(`/w/${seg}b/x.md`, ['**/*a*a*a*a*a*a*b/**'])).toBe(true);
  });
});

// [claims: capabilities/integration-surfaces#extension-refresh-throttle]
describe.skipIf(process.platform === 'win32')('killProcessTree', () => {
  it('a grandchild does not survive the group kill', async () => {
    const child = spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const gpid = await new Promise<number>((res) => { child.stdout!.once('data', (d: Buffer) => res(Number(d.toString().trim()))); });
    expect(() => process.kill(gpid, 0)).not.toThrow();
    const closed = new Promise((r) => child.on('close', r));
    killProcessTree(child, 'SIGTERM');
    await closed;
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(gpid, 0)).toThrow();
  });

  it('piping still works for a detached child', async () => {
    const child = spawn('sh', ['-c', 'echo hi'], { detached: true });
    const out = await new Promise<string>((res) => { let b = ''; child.stdout.on('data', (d: Buffer) => { b += d; }); child.on('close', () => res(b)); });
    expect(out.trim()).toBe('hi');
  });
});
