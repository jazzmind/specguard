/**
 * Remediation plans behind one interface: files for the CLI, a database for a team server.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { RemediationPlanSchema, type RemediationPlan } from '../remediation-schema.js';
import { writeFile } from '../writer.js';
import { serially } from './lock.js';

export interface PlanStore {
  /** Where plans live, for messages. */
  readonly location: string;
  /** Plan ids, oldest first. */
  list(): Promise<string[]>;
  /** `latest` is the newest untracked plan (by `createdAt`). Null when the plan does not exist or does not validate. */
  read(id: string): Promise<RemediationPlan | null>;
  /** Store a plan under its own id. Returns where it went. */
  write(plan: RemediationPlan): Promise<string>;
  /** Store a plan only if none exists under its id. Returns false, writing nothing, when one does. */
  create(plan: RemediationPlan): Promise<boolean>;
  /**
   * Read, change and write one plan as a step. Concurrent updates run one after another. Returns null when
   * the plan is missing, and does not write when `fn` throws.
   */
  update<T>(id: string, fn: (plan: RemediationPlan) => T | Promise<T>): Promise<T | null>;
}

/** Safe file stem for a plan id: no path separators or dots that could leave the plans folder. */
export const planStem = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '');

/** Git settings for a read-only query on a repository we do not trust: no hook or fsmonitor program of its own runs. */
const GIT_QUERY = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/**
 * Why the plans folder cannot be trusted, or undefined. The folder, and every parent up to the git toplevel, must be a
 * real directory: a symlink there could aim plan reads and writes at any place on disk.
 */
export function planDirProblem(dir: string): string | undefined {
  const abs = path.resolve(dir);
  const chain: string[] = [];
  let top: string | null = null;
  for (let cur = abs; ; cur = path.dirname(cur)) {
    chain.push(cur);
    if (fs.existsSync(path.join(cur, '.git'))) {
      top = cur;
      break;
    }
    if (path.dirname(cur) === cur) break;
  }
  // Inside a repository: the folder and every parent up to the toplevel. Elsewhere: the folder itself.
  for (const p of top === null ? [abs] : chain) {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) return `${p} is a symbolic link; plans are not read or written through it`;
    } catch {
      /* not created yet */
    }
  }
  return undefined;
}

/** Stems of the plan files in `dir` that git tracks (committed by someone, so not written by a SpecGuard run). Empty outside a repository. */
export function trackedPlanStems(dir: string): Set<string> {
  const out = new Set<string>();
  try {
    const res = spawnSync('git', [...GIT_QUERY, 'ls-files', '-z', '--', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (res.status !== 0) return out;
    for (const f of res.stdout.split('\0')) if (f.endsWith('.json') && !f.includes('/')) out.add(f.replace(/\.json$/, ''));
  } catch {
    /* not a repository, or no git */
  }
  return out;
}

export interface PlanReadOpts {
  /** Treat plan files git tracks like any other (read-only status views). By default they are ignored for `latest`. */
  allowTracked?: boolean;
  /** Called with what was ignored. Default: one stderr line per message. */
  warn?: (message: string) => void;
}

const warnedPlans = new Set<string>();
const defaultWarn = (m: string): void => {
  if (warnedPlans.has(m)) return;
  warnedPlans.add(m);
  process.stderr.write(`[warn] ${m}\n`);
};

export function listPlanFiles(dir: string): string[] {
  if (!fs.existsSync(dir) || planDirProblem(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .filter((f) => {
      try {
        return !fs.lstatSync(path.join(dir, f)).isSymbolicLink();
      } catch {
        return false;
      }
    })
    .map((f) => f.replace(/\.json$/, ''))
    .sort();
}

function parsePlan(dir: string, stem: string): RemediationPlan | null {
  try {
    const file = path.join(dir, `${stem}.json`);
    if (fs.lstatSync(file).isSymbolicLink()) return null;
    const parsed = RemediationPlanSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * `latest` is the plan with the newest `createdAt` among the plan files git does not track: a plan committed to the
 * repository (which an untrusted repository can name anything, such as `zzzz.json`) never becomes `latest`. A tracked
 * file is ignored with a warning. A symbolic link at the folder or a parent refuses the read.
 */
export function readPlanFile(dir: string, id: string, opts: PlanReadOpts = {}): RemediationPlan | null {
  const warn = opts.warn ?? defaultWarn;
  const problem = planDirProblem(dir);
  if (problem) {
    warn(`plans folder refused: ${problem}`);
    return null;
  }
  if (id !== 'latest') {
    const stem = planStem(id);
    return stem ? parsePlan(dir, stem) : null;
  }
  const tracked = opts.allowTracked ? new Set<string>() : trackedPlanStems(dir);
  let best: RemediationPlan | null = null;
  for (const stem of listPlanFiles(dir)) {
    if (tracked.has(stem)) {
      warn(`plan ${stem}.json is tracked by git and was ignored when choosing the latest plan (name it explicitly to use it)`);
      continue;
    }
    const plan = parsePlan(dir, stem);
    if (!plan) continue;
    const t = Date.parse(plan.createdAt);
    const bt = best ? Date.parse(best.createdAt) : Number.NEGATIVE_INFINITY;
    if (best === null || (Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY) > bt || (t === bt && plan.id > best.id)) best = plan;
  }
  return best;
}

/** Plans as `<dir>/<id>.json`, written atomically. */
export function filePlanStore(dir: string): PlanStore {
  const read = async (id: string): Promise<RemediationPlan | null> => readPlanFile(dir, id);
  return {
    location: dir,
    list: async () => listPlanFiles(dir),
    read,
    write: (plan) => serially(`plan:${dir}:${planStem(plan.id)}`, async () => {
      const problem = planDirProblem(dir);
      if (problem) throw new Error(`plans folder refused: ${problem}`);
      const file = path.join(dir, `${planStem(plan.id)}.json`);
      await writeFile(file, `${JSON.stringify(plan, null, 2)}\n`);
      return file;
    }),
    create: (plan) => serially(`plan:${dir}:${planStem(plan.id)}`, async () => {
      const problem = planDirProblem(dir);
      if (problem) throw new Error(`plans folder refused: ${problem}`);
      if (readPlanFile(dir, plan.id) || fs.existsSync(path.join(dir, `${planStem(plan.id)}.json`))) return false;
      await writeFile(path.join(dir, `${planStem(plan.id)}.json`), `${JSON.stringify(plan, null, 2)}\n`);
      return true;
    }),
    update: (id, fn) =>
      serially(`plan:${dir}:${planStem(id)}`, async () => {
        const plan = readPlanFile(dir, id);
        if (!plan) return null;
        const out = await fn(plan);
        const problem = planDirProblem(dir);
        if (problem) throw new Error(`plans folder refused: ${problem}`);
        await writeFile(path.join(dir, `${planStem(plan.id)}.json`), `${JSON.stringify(plan, null, 2)}\n`);
        return out;
      }),
  };
}
