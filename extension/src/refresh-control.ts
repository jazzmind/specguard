/**
 * Pure helpers that keep the extension from starting a storm of CLI processes: a debounced, single-flight refresh
 * scheduler, a glob matcher for watcher paths, and a bounded-concurrency map. No `vscode` import, so they unit-test
 * without a host.
 *
 * Spec: specs/capabilities/integration-surfaces.md
 */
import { spawn } from 'node:child_process';

/** Quiet period after the last watcher event before a refresh starts (trailing edge). */
export const REFRESH_DEBOUNCE_MS = 2_000;
/** A steady stream of events still refreshes at least this often. */
export const REFRESH_MAX_WAIT_MS = 10_000;
/** Most CLI processes `warmProjectConfigs` runs at once. */
export const WARM_CONCURRENCY = 3;
/** A folder resolved more recently than this is not resolved again unless its `.specguard/` config changed. */
export const WARM_FRESH_MS = 30_000;
/** A CLI call made by a refresh (`overlay resolve`, `status`) is killed and rejected after this long. */
export const CLI_REFRESH_TIMEOUT_MS = 60_000;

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

/** Most alternatives a `{a,b}` brace group may expand to; a pattern over the cap is treated as bad. */
const MAX_BRACE_EXPANSIONS = 64;
/** Most characters of one glob; a longer one is treated as bad. */
const MAX_GLOB_LENGTH = 512;

/** Expand `{a,b}` groups (nested too) into plain alternatives. Throws past the cap. */
function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  let depth = 0;
  let close = -1;
  const commas: number[] = [];
  for (let i = open; i < glob.length; i++) {
    const c = glob[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { close = i; break; } }
    else if (c === ',' && depth === 1) commas.push(i);
  }
  if (close < 0) throw new Error('unbalanced brace');
  const bounds = [open, ...commas, close];
  const pre = glob.slice(0, open);
  const post = glob.slice(close + 1);
  const out: string[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    for (const alt of expandBraces(glob.slice(bounds[i]! + 1, bounds[i + 1]!))) {
      for (const rest of expandBraces(post)) {
        out.push(pre + alt + rest);
        if (out.length > MAX_BRACE_EXPANSIONS) throw new Error('too many brace alternatives');
      }
    }
  }
  return out;
}

type Tok = { t: 'lit'; c: string } | { t: 'any' } | { t: 'star' } | { t: 'set'; neg: boolean; items: Array<string | [string, string]> };

/** One non-`**` path segment as wildcard tokens (`*`, `?`, `[a-z]`, literals). Segments never contain `/`. */
function tokenizeSegment(seg: string, ci: boolean): Tok[] {
  const lc = (c: string): string => (ci ? c.toLowerCase() : c);
  const toks: Tok[] = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === '*') { if (toks[toks.length - 1]?.t !== 'star') toks.push({ t: 'star' }); }
    else if (c === '?') toks.push({ t: 'any' });
    else if (c === '[') {
      const end = seg.indexOf(']', i + 2);
      if (end < 0) { toks.push({ t: 'lit', c: lc(c) }); continue; }
      let body = seg.slice(i + 1, end);
      let neg = false;
      if (body[0] === '!' || body[0] === '^') { neg = true; body = body.slice(1); }
      const items: Array<string | [string, string]> = [];
      for (let k = 0; k < body.length; k++) {
        if (body[k + 1] === '-' && k + 2 < body.length) { items.push([lc(body[k]!), lc(body[k + 2]!)]); k += 2; } else items.push(lc(body[k]!));
      }
      toks.push({ t: 'set', neg, items });
      i = end;
    } else toks.push({ t: 'lit', c: lc(c) });
  }
  return toks;
}

function tokMatches(tok: Tok, ch: string): boolean {
  if (tok.t === 'lit') return tok.c === ch;
  if (tok.t === 'any') return true;
  if (tok.t === 'set') {
    const hit = tok.items.some((it) => (typeof it === 'string' ? it === ch : ch >= it[0] && ch <= it[1]));
    return hit !== tok.neg;
  }
  return false;
}

/** Two-pointer wildcard match with single-star backtracking: O(text x pattern), never exponential. */
function matchTokens(toks: readonly Tok[], text: string): boolean {
  let p = 0; let i = 0; let starP = -1; let starI = 0;
  while (i < text.length) {
    const tok = toks[p];
    if (tok && tok.t === 'star') { starP = p++; starI = i; }
    else if (tok && tokMatches(tok, text[i]!)) { p++; i++; }
    else if (starP >= 0) { p = starP + 1; i = ++starI; }
    else return false;
  }
  while (toks[p]?.t === 'star') p++;
  return p === toks.length;
}

type Segment = '**' | Tok[];

/** The pattern as path segments, with runs of `**` collapsed to one, so matching cannot backtrack exponentially. */
function compileSegments(glob: string, ci: boolean): Segment[] {
  const parts = glob.replace(/\\/g, '/').split('/');
  const out: Segment[] = [];
  for (const p of parts) {
    if (p === '**') { if (out[out.length - 1] !== '**') out.push('**'); } else out.push(tokenizeSegment(p, ci));
  }
  return out;
}

/** Match `segs` against path segments: `**` matches zero or more whole segments. Memoised, so O(pattern x path). */
function matchSegments(segs: readonly Segment[], parts: readonly string[], ci: boolean): boolean {
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    if (i === segs.length) return j === parts.length;
    const key = i * (parts.length + 1) + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const seg = segs[i]!;
    let r: boolean;
    if (seg === '**') {
      r = go(i + 1, j) || (j < parts.length && go(i, j + 1));
    } else r = j < parts.length && matchTokens(seg, ci ? parts[j]!.toLowerCase() : parts[j]!) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

export interface CompiledGlob { test(file: string): boolean }

/**
 * Compile a VS Code style glob (`**`, `*`, `?`, `{a,b}`, `[abc]`). A pattern that does not start with `**`, `/` or a
 * drive letter matches at any depth, like `files.watcherExclude`; a trailing `/**` also matches the folder itself.
 * Throws on a malformed pattern.
 */
export function compileGlob(glob: string, caseInsensitive = false): CompiledGlob {
  if (glob.length > MAX_GLOB_LENGTH) throw new Error('pattern too long');
  const anchored = glob.startsWith('/') || glob.startsWith('\\') || /^[A-Za-z]:/.test(glob) || glob.startsWith('**');
  const alts = expandBraces(glob).map((g) => {
    const segs = compileSegments(g, caseInsensitive);
    return anchored ? segs : (['**', ...segs] as Segment[]);
  });
  return {
    test(file: string): boolean {
      const p = file.replace(/\\/g, '/');
      const parts = p.split('/');
      return alts.some((segs) => matchSegments(segs, parts, caseInsensitive));
    },
  };
}

export interface MatchOptions {
  /** Default: true on Windows. */
  caseInsensitive?: boolean;
  /** Called once per malformed pattern (it is then skipped). Default: `console.warn`. */
  onBadPattern?: (pattern: string, err: unknown) => void;
}

const compiled = new Map<string, CompiledGlob | null>();

/** Forget compiled patterns (call when the configuration changes). */
export function clearGlobCache(): void {
  compiled.clear();
}

function compiledFor(pattern: string, ci: boolean, o: MatchOptions): CompiledGlob | null {
  const key = `${ci ? 'i' : 's'}|${pattern}`;
  if (compiled.has(key)) return compiled.get(key) ?? null;
  let c: CompiledGlob | null = null;
  try { c = compileGlob(pattern, ci); } catch (err) { (o.onBadPattern ?? ((p, e) => console.warn(`SpecGuard: ignoring bad watch-exclude pattern ${JSON.stringify(p)}: ${String(e)}`)))(pattern, err); }
  compiled.set(key, c);
  return c;
}

/** True when `file` (absolute) matches a glob in `patterns`. Bad patterns are skipped (warned once); compiled patterns are cached. */
export function isExcludedPath(file: string, patterns: readonly string[], o: MatchOptions = {}): boolean {
  const ci = o.caseInsensitive ?? process.platform === 'win32';
  for (const pat of patterns) {
    if (!pat) continue;
    const c = compiledFor(pat, ci, o);
    if (c?.test(file)) return true;
  }
  return false;
}

/** Structural type of the part of a VS Code file watcher the filter needs. */
export interface WatcherLike<U extends { fsPath: string }> {
  onDidCreate(l: (u: U) => unknown): unknown;
  onDidChange(l: (u: U) => unknown): unknown;
  onDidDelete?(l: (u: U) => unknown): unknown;
}

/** Subscribe `onEvent` to a watcher's events, dropping those whose path `isExcluded` says to ignore. The one wiring every spec watcher uses. */
export function attachFilteredWatcher<U extends { fsPath: string }>(w: WatcherLike<U>, isExcluded: (fsPath: string) => boolean, onEvent: (u: U, kind: 'create' | 'update' | 'delete') => void): void {
  const wrap = (kind: 'create' | 'update' | 'delete') => (u: U): void => { if (!isExcluded(u.fsPath)) onEvent(u, kind); };
  w.onDidCreate(wrap('create'));
  w.onDidChange(wrap('update'));
  w.onDidDelete?.(wrap('delete'));
}

/**
 * Signal a child and everything it started. POSIX: the child must have been spawned `detached` (its own process
 * group), and the group `-pid` is signalled. Windows: `taskkill /T /F`. Without a pid, or when the group signal
 * fails, falls back to `child.kill`.
 */
export function killProcessTree(child: { pid?: number; kill(signal?: NodeJS.Signals): unknown }, signal: NodeJS.Signals): void {
  const pid = child.pid;
  try {
    if (pid && process.platform === 'win32') {
      const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      k.on('error', () => { try { child.kill(signal); } catch { /* gone */ } });
      return;
    }
    if (pid) { process.kill(-pid, signal); return; }
  } catch { /* fall through to the plain kill */ }
  try { child.kill(signal); } catch { /* already gone */ }
}

/**
 * Kill a child that outlives `timeoutMs` (SIGTERM, then SIGKILL) and call `onTimeout`, so one hung CLI cannot block
 * every later refresh. With `tree`, the whole process tree is killed (see `killProcessTree`). Returns a function that
 * disarms it, including the pending SIGKILL, when the child exits.
 */
export function armChildTimeout(child: { pid?: number; kill(signal?: NodeJS.Signals): unknown }, timeoutMs: number, onTimeout: () => void, killGraceMs = 2_000, tree = false): () => void {
  let kill9: ReturnType<typeof setTimeout> | undefined;
  const send = (sig: NodeJS.Signals): void => { if (tree) killProcessTree(child, sig); else { try { child.kill(sig); } catch { /* already gone */ } } };
  const t = setTimeout(() => {
    send('SIGTERM');
    kill9 = setTimeout(() => send('SIGKILL'), killGraceMs);
    kill9.unref?.();
    onTimeout();
  }, timeoutMs);
  return () => { clearTimeout(t); if (kill9) clearTimeout(kill9); };
}

/** The patterns whose value is `true` in a `files.watcherExclude`-shaped object. */
export function enabledGlobs(obj: Record<string, unknown> | undefined): string[] {
  return Object.entries(obj ?? {}).filter(([, v]) => v === true).map(([k]) => k);
}

/** Map `items` with at most `limit` calls of `fn` in flight at once. After the first rejection no new item starts, and the promise rejects. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]!); } catch (err) { failed = true; throw err; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Whether a folder resolved at `at` with config signature `sig` can skip a new resolution. */
export function canSkipWarm(prev: { at: number; sig: string } | undefined, sig: string, now: number, freshMs = WARM_FRESH_MS): boolean {
  return Boolean(prev && prev.sig === sig && now - prev.at < freshMs);
}

export interface Warmer {
  /** Resolve each folder, at most `concurrency` at a time. `force` bypasses the freshness skip (manual refresh). */
  warm(folders: readonly string[], opts?: { force?: boolean }): Promise<void>;
}

/**
 * Warm-up with a freshness skip. The entry is recorded only after the resolve finishes, and a folder being resolved
 * has its in-flight promise shared, so a concurrent warm-up awaits it instead of skipping on an empty cache.
 * `signature(folder)` must change whenever the answer could: the folder's config files, the overlay registry,
 * `SPECGUARD_OVERLAY` / `SPECGUARD_CONFIG` and the resolved config file.
 */
export function createWarmer(o: {
  resolve: (folder: string) => Promise<unknown>;
  signature: (folder: string) => string;
  now?: () => number;
  freshMs?: number;
  concurrency?: number;
}): Warmer {
  const now = o.now ?? Date.now;
  const done = new Map<string, { at: number; sig: string }>();
  const inflight = new Map<string, { promise: Promise<void>; sig: string }>();
  const one = (folder: string, force: boolean): Promise<void> => {
    // The signature is taken before the resolve starts: a change during the resolve must trigger another one.
    const sig = o.signature(folder);
    const running = inflight.get(folder);
    if (running && !force && running.sig === sig) return running.promise;
    if (!running && !force && canSkipWarm(done.get(folder), sig, now(), o.freshMs)) return Promise.resolve();
    const start = (): Promise<void> => o.resolve(folder).then(() => { done.set(folder, { at: now(), sig }); });
    // A forced call, or a changed signature, chains a new resolve after the one in flight instead of joining it.
    const p: Promise<void> = (running ? running.promise.catch(() => undefined).then(start) : start());
    const entry = { promise: p, sig };
    inflight.set(folder, entry);
    void p.then(() => undefined, () => undefined).then(() => { if (inflight.get(folder) === entry) inflight.delete(folder); });
    return p;
  };
  return {
    async warm(folders, opts = {}): Promise<void> {
      await mapLimit(folders, o.concurrency ?? WARM_CONCURRENCY, (f) => one(f, Boolean(opts.force)));
    },
  };
}

/**
 * Collect items during a burst and hand them to `run` together: one run per burst (debounced, single-flight), not one
 * per item. Items added while `run` is going wait for the next run.
 */
export function createBurstCollector<T>(run: (items: T[]) => Promise<void>, opts: { debounceMs?: number; maxWaitMs?: number } = {}): { add(item: T): void; dispose(): void } {
  const pending = new Set<T>();
  const scheduler = createRefreshScheduler(async () => {
    const items = [...pending];
    pending.clear();
    if (items.length > 0) await run(items);
  }, opts);
  return { add(item: T): void { pending.add(item); scheduler.request(); }, dispose(): void { pending.clear(); scheduler.dispose(); } };
}

/** Most specs one auto-docs burst regenerates; above it the run is skipped with a notice. */
export const AUTO_DOCS_MAX_SPECS = 20;
/** Auto-docs CLI runs at once. */
export const AUTO_DOCS_CONCURRENCY = 2;

/** The spec key (`a/b`) of a spec path under `specs/`, or undefined. */
export function specKeyOf(specRel: string): string | undefined {
  const m = specRel.match(/specs[/\\](.+)\.md$/i);
  return m ? m[1]!.replace(/\\/g, '/') : undefined;
}

/**
 * Regenerate docs for a burst of changed specs: `docs --spec <key>` per spec (the CLI refuses a bare `docs`), at most
 * `AUTO_DOCS_CONCURRENCY` at a time. Above `AUTO_DOCS_MAX_SPECS` nothing runs and a notice suggests `docs --all`.
 * Logs `pass` only when every run exits 0, else `fail` with the count.
 */
export async function runAutoDocsBurst(specRels: readonly string[], deps: {
  runCli: (args: string[]) => Promise<number>;
  log: (status: 'pass' | 'fail' | 'info', message: string) => void;
  notify?: (message: string) => void;
}): Promise<void> {
  const keys = [...new Set(specRels.map(specKeyOf).filter((k): k is string => Boolean(k)))];
  if (keys.length === 0) return;
  if (keys.length > AUTO_DOCS_MAX_SPECS) {
    const msg = `${keys.length} specs changed at once: auto-docs skipped. Run \`specguard docs --all\` to regenerate.`;
    deps.log('info', msg);
    deps.notify?.(msg);
    return;
  }
  let failed = 0;
  try {
    await mapLimit(keys, AUTO_DOCS_CONCURRENCY, async (k) => {
      let code = 1;
      try { code = await deps.runCli(['docs', '--spec', k]); } catch { code = 1; }
      if (code !== 0) failed++;
    });
  } catch { failed = failed || 1; }
  if (failed === 0) deps.log('pass', `auto-generated for ${keys.length === 1 ? keys[0] : `${keys.length} specs`}`);
  else deps.log('fail', `auto-docs failed for ${failed} of ${keys.length} spec${keys.length === 1 ? '' : 's'}`);
}
