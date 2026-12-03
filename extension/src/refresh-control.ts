/**
 * Pure helpers that keep the extension from starting a storm of CLI processes: a debounced, single-flight refresh
 * scheduler, a glob matcher for watcher paths, and a bounded-concurrency map. No `vscode` import, so they unit-test
 * without a host.
 *
 * Spec: specs/capabilities/integration-surfaces.md
 */

/** Quiet period after the last watcher event before a refresh starts (trailing edge). */
export const REFRESH_DEBOUNCE_MS = 2_000;
/** A steady stream of events still refreshes at least this often. */
export const REFRESH_MAX_WAIT_MS = 10_000;
/** Most CLI processes `warmProjectConfigs` runs at once. */
export const WARM_CONCURRENCY = 3;
/** A folder resolved more recently than this is not resolved again unless its `.specguard/` config changed. */
export const WARM_FRESH_MS = 30_000;

/** Built-in watcher exclusions: generated trees that can hold hundreds of spec files. */
export const DEFAULT_WATCH_EXCLUDE = ['**/node_modules/**', '**/.git/**', '**/.claude/worktrees/**', '**/data/upgrade/**'];

export interface RefreshScheduler {
  /** Automatic callers: debounced (trailing edge, with a maximum wait), then single-flight. */
  request(): void;
  /** Manual callers: no debounce, but joins the single-flight. Resolves when the run that covers it finishes. */
  runNow(): Promise<void>;
  dispose(): void;
}

/**
 * At most one `run` at a time. A request made while one runs sets a flag that starts exactly one more run afterwards;
 * `runNow` callers during a run wait for that one extra run.
 */
export function createRefreshScheduler(
  run: () => Promise<void>,
  opts: { debounceMs?: number; maxWaitMs?: number } = {},
): RefreshScheduler {
  const debounceMs = opts.debounceMs ?? REFRESH_DEBOUNCE_MS;
  const maxWaitMs = opts.maxWaitMs ?? REFRESH_MAX_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstPending: number | undefined;
  let running: Promise<void> | undefined;
  let rerun = false;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    firstPending = undefined;
  };

  const start = (): Promise<void> => {
    if (running) {
      rerun = true;
      return running.then(() => follow());
    }
    const p = (async () => {
      try { await run(); } catch { /* a failed refresh must not stop later ones */ }
    })().then(() => {
      running = undefined;
      if (rerun && !disposed) { rerun = false; void start(); }
    });
    running = p;
    return p;
  };
  // Waits for the extra run that `rerun` triggered, if any.
  const follow = (): Promise<void> => running ?? Promise.resolve();

  return {
    request(): void {
      if (disposed) return;
      const now = Date.now();
      firstPending ??= now;
      if (timer) clearTimeout(timer);
      const wait = Math.max(0, Math.min(debounceMs, firstPending + maxWaitMs - now));
      timer = setTimeout(() => { clearTimer(); void start(); }, wait);
    },
    runNow(): Promise<void> {
      if (disposed) return Promise.resolve();
      clearTimer();
      return start();
    },
    dispose(): void { disposed = true; clearTimer(); },
  };
}

/** Convert a VS Code style glob (`**`, `*`, `?`, `{a,b}`, `[abc]`) to a RegExp over forward-slash paths. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { braces++; re += '(?:'; }
    else if (c === '}' && braces > 0) { braces--; re += ')'; }
    else if (c === ',' && braces > 0) re += '|';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end < 0) re += '\\[';
      else { re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = end; }
    } else re += c.replace(/[.+^$()|\\/]/g, (m) => (m === '/' ? '/' : `\\${m}`));
  }
  return new RegExp(`^${re}$`);
}

/**
 * True when `file` (absolute) is under a folder or matches a glob in `patterns`. A pattern ending in `/**` also
 * excludes the directory itself; patterns are matched against the absolute path and against each path suffix, so a
 * relative pattern such as `build/**` applies at any depth like VS Code's `files.watcherExclude` does for `**`-led ones.
 */
export function isExcludedPath(file: string, patterns: readonly string[]): boolean {
  const p = file.replace(/\\/g, '/');
  for (const pat of patterns) {
    if (!pat) continue;
    const g = pat.replace(/\\/g, '/');
    const rx = globToRegExp(g);
    if (rx.test(p)) return true;
    if (g.endsWith('/**') && globToRegExp(g.slice(0, -3)).test(p)) return true;
    // Un-anchored relative pattern: try each suffix of the path.
    if (!g.startsWith('**') && !g.startsWith('/') && !/^[A-Za-z]:/.test(g)) {
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) if (rx.test(parts.slice(i).join('/'))) return true;
    }
  }
  return false;
}

/** The patterns whose value is `true` in a `files.watcherExclude`-shaped object. */
export function enabledGlobs(obj: Record<string, unknown> | undefined): string[] {
  return Object.entries(obj ?? {}).filter(([, v]) => v === true).map(([k]) => k);
}

/** Map `items` with at most `limit` calls of `fn` in flight at once. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Whether a folder resolved at `at` with config signature `sig` can skip a new resolution. */
export function canSkipWarm(prev: { at: number; sig: string } | undefined, sig: string, now: number, freshMs = WARM_FRESH_MS): boolean {
  return Boolean(prev && prev.sig === sig && now - prev.at < freshMs);
}
