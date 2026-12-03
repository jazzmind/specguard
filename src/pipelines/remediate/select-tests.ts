/**
 * Test selection: package -> importing files -> specs (inverted drift registry) -> claim-tagged
 * tests. Selected tests run FIRST for fast failure; the full suite always runs afterwards.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { Candidate } from '../../core/advisory.js';
import { testId } from '../../core/behavior-verdict.js';
import { parseClaimRef } from '../../core/claims.js';
import { loadRegistry, type DriftRegistry } from '../../core/drift-registry.js';
import type { TestCaseResult } from '../../core/test-results.js';
import { glob } from 'tinyglobby';
import { getRunnerAdapter, type RunnerId } from '../../adapters/test-runners.js';
import type { TestJob } from './steps.js';

const SOURCE_GLOBS = ['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,vue,svelte}', '**/*.py', '**/*.go', '**/*.rs', '**/*.{java,kt,groovy}'];
const IGNORE = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/.venv/**', '**/venv/**', '**/target/**', '**/.specguard/**', '**/vendor/**'];

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A regex that matches an import of `pkg` in the source of its ecosystem. */
export function importPattern(c: Pick<Candidate, 'ecosystem' | 'package'>): RegExp {
  const pkg = c.package;
  switch (c.ecosystem.toLowerCase()) {
    case 'npm':
      return new RegExp(`(?:from\\s*|require\\s*\\(\\s*|import\\s*\\(\\s*|import\\s+)['"]${esc(pkg)}(?:/[^'"]*)?['"]`);
    case 'pypi': {
      const mod = esc(pkg.toLowerCase().replace(/[-.]/g, '_')).replace(/_/g, '[-_.]');
      return new RegExp(`^\\s*(?:from|import)\\s+${mod}(?:\\.|\\s|$)`, 'im');
    }
    case 'go':
      return new RegExp(`["\`]${esc(pkg)}(?:/[^"\`]*)?["\`]`);
    case 'crates.io':
      return new RegExp(`\\b(?:use|extern\\s+crate)\\s+${esc(pkg.replace(/-/g, '_'))}\\b`);
    default: {
      // Maven/Gradle: group:artifact -> imports under the group id.
      const group = pkg.split(':')[0];
      return new RegExp(`^\\s*import\\s+(?:static\\s+)?${esc(group)}\\.`, 'm');
    }
  }
}

/** Source files (repo-relative to `root`) under `projectDir` that import the candidate's package. */
export async function importingFiles(root: string, projectDir: string, c: Pick<Candidate, 'ecosystem' | 'package'>): Promise<string[]> {
  const pattern = importPattern(c);
  const files = await glob(SOURCE_GLOBS, { cwd: projectDir, absolute: true, ignore: IGNORE, onlyFiles: true }).catch(() => [] as string[]);
  const hits: string[] = [];
  for (const abs of files) {
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (pattern.test(text)) hits.push(path.relative(root, abs).split(path.sep).join('/'));
  }
  return hits.sort();
}


const MAX_SCAN_FILES = 2000;
const MAX_HITS = 500;
const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const JS_SWAP: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const JS_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](\.{1,2}(?:\/[^'"\n]*)?)['"]/g;

/** Files (absolute) a JS/TS file imports through a relative specifier, resolved against the scanned set. */
function jsTargets(file: string, text: string, known: Set<string>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(JS_IMPORT)) {
    const base = path.resolve(path.dirname(file), m[1]);
    const ext = path.extname(base);
    const cands = [base];
    if (JS_SWAP[ext]) cands.push(...JS_SWAP[ext].map((e) => base.slice(0, -ext.length) + e));
    cands.push(...JS_EXTS.map((e) => base + e), ...JS_EXTS.map((e) => path.join(base, `index${e}`)));
    const hit = cands.find((c) => known.has(c));
    if (hit) out.push(hit);
  }
  return out;
}

function pyTargets(file: string, text: string, projectDir: string, known: Set<string>): string[] {
  const out: string[] = [];
  const add = (dir: string, mod: string, names: string[]): void => {
    const parts = mod ? mod.split('.') : [];
    const stems = [path.join(dir, ...parts)];
    for (const n of names) stems.push(path.join(dir, ...parts, n));
    for (const st of stems) for (const c of [`${st}.py`, path.join(st, '__init__.py')]) if (known.has(c)) out.push(c);
  };
  for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+([^\n#]+)/gm)) {
    const names = m[3].replace(/[()]/g, '').split(',').map((n) => n.trim().split(/\s+as\s+/)[0]).filter((n) => /^\w+$/.test(n));
    if (m[1]) {
      let dir = path.dirname(file);
      for (let i = 1; i < m[1].length; i += 1) dir = path.dirname(dir);
      add(dir, m[2], names);
    } else {
      for (const root of [projectDir, path.join(projectDir, 'src')]) add(root, m[2], names);
    }
  }
  for (const m of text.matchAll(/^[ \t]*import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*)/gm)) {
    for (const mod of m[1].split(',').map((x) => x.trim())) for (const root of [projectDir, path.join(projectDir, 'src')]) add(root, mod, []);
  }
  return out;
}

/**
 * Source files (repo-relative to `root`) that import `changedFile` directly or through up to `maxDepth` hops of
 * imports (JS/TS relative specifiers, Python modules), plus the `_test.go` files beside a changed Go file. The caller
 * keeps only those that are test files present in the baseline results. Bounded: at most 2000 files are scanned and
 * 500 returned. Anything else gives an empty list.
 */
export async function reverseImporters(root: string, projectDir: string, changedFile: string, opts: { maxDepth?: number } = {}): Promise<string[]> {
  const target = path.resolve(root, changedFile);
  const rel = (abs: string): string => path.relative(root, abs).split(path.sep).join('/');
  if (target.endsWith('.go')) {
    if (target.endsWith('_test.go')) return [];
    const dir = path.dirname(target);
    const files = await glob('*_test.go', { cwd: dir, absolute: true, ignore: IGNORE, onlyFiles: true }).catch(() => [] as string[]);
    return files.map(rel).sort().slice(0, MAX_HITS);
  }
  const ext = path.extname(target);
  const isJs = JS_EXTS.includes(ext) || ext === '.vue' || ext === '.svelte';
  if (!isJs && ext !== '.py') return [];
  const all = await glob(isJs ? ['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}'] : ['**/*.py'], { cwd: projectDir, absolute: true, ignore: IGNORE, onlyFiles: true }).catch(() => [] as string[]);
  const files = all.slice(0, MAX_SCAN_FILES);
  const known = new Set(files);
  const importers = new Map<string, string[]>(); // target -> files importing it
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const t of new Set(isJs ? jsTargets(f, text, known) : pyTargets(f, text, projectDir, known))) {
      if (t === f) continue;
      const list = importers.get(t) ?? [];
      list.push(f);
      importers.set(t, list);
    }
  }
  const seen = new Set<string>([target]);
  let frontier = [target];
  for (let depth = 0; depth < (opts.maxDepth ?? 3) && frontier.length; depth += 1) {
    const next: string[] = [];
    for (const t of frontier) {
      for (const f of importers.get(t) ?? []) {
        if (seen.has(f)) continue;
        seen.add(f);
        next.push(f);
        if (seen.size > MAX_HITS) return [...seen].slice(1).map(rel).sort();
      }
    }
    frontier = next;
  }
  return [...seen].slice(1).map(rel).sort();
}

/** Spec keys whose drift-registry file lists include any of `files`. */
export function specsForFiles(registry: DriftRegistry, files: string[]): Set<string> {
  const set = new Set(files.map((f) => f.replace(/\\/g, '/')));
  const out = new Set<string>();
  for (const entry of Object.values(registry)) {
    for (const key of Object.keys(entry.files)) {
      const norm = key.replace(/\\/g, '/');
      if (set.has(norm) || [...set].some((f) => norm.endsWith(`/${f}`))) {
        out.add(entry.specKey);
        break;
      }
    }
  }
  return out;
}

export interface Selection {
  /** Selected test ids. */
  ids: string[];
  /** Test files to run first (repo-relative). */
  files: string[];
  claimTagged: number;
  importing: number;
  importingFiles: string[];
  specKeys: string[];
}

/** Choose tests from a full (baseline) run: claim-tagged tests of affected specs + tests in importing files. */
export function selectTests(tests: TestCaseResult[], imports: string[], specKeys: Set<string>): Selection {
  const importSet = new Set(imports);
  const ids = new Set<string>();
  const files = new Set<string>();
  let claimTagged = 0;
  let importing = 0;
  for (const t of tests) {
    const tagged = t.claims.some((c) => {
      const ref = parseClaimRef(c);
      return ref ? specKeys.has(ref.specKey) : false;
    });
    const imp = importSet.has(t.file);
    if (tagged) claimTagged += 1;
    if (imp) importing += 1;
    if (tagged || imp) {
      ids.add(testId(t));
      files.add(t.file);
    }
  }
  return { ids: [...ids].sort(), files: [...files].sort(), claimTagged, importing, importingFiles: imports, specKeys: [...specKeys].sort() };
}

/** Per-job selection (paths relative to the job's cwd). Jobs whose runner cannot take a selection are omitted. */
export function selectionByJob(jobs: TestJob[], root: string, files: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const job of jobs) {
    const adapter = getRunnerAdapter(job.runner as RunnerId);
    if (adapter.selectionFlags(['probe']) === '') continue;
    const prefix = path.relative(root, job.cwd).split(path.sep).join('/');
    const mine = files
      .filter((f) => !prefix || f.startsWith(`${prefix}/`))
      .map((f) => (prefix ? f.slice(prefix.length + 1) : f));
    const list = job.runner === 'go' ? [...new Set(mine.map((f) => `./${path.posix.dirname(f)}`))] : mine;
    if (list.length) out.set(job.key, list);
  }
  return out;
}

export function loadRegistryAt(...roots: string[]): DriftRegistry {
  for (const r of roots) {
    const reg = loadRegistry(r);
    if (Object.keys(reg).length) return reg;
  }
  return {};
}
