/**
 * The facts the auto-merge gate asks for, gathered from a remediation run: whether the finding is gone at the
 * shipped commit, whether the claims the selected tests protect are approved, and the lockfile and manifest text
 * before and after. Each builder returns nothing when it cannot answer, and the policy refuses on nothing.
 *
 * Spec: specs/capabilities/auto-merge-gate.md
 */
import type { Advisory } from '../../core/advisory.js';
import { approvalsFrom, indexApprovals } from '../../core/approvals.js';
import { claimHashOf } from '../../core/claim-hash.js';
import { parseClaimRef } from '../../core/claims.js';
import { isLockfile, isManifestFile, type AutoMergeInput } from '../../core/auto-merge-policy.js';
import { isJvmManifestFile } from '../../core/jvm-manifest-bump.js';
import type { HistoryEntry } from '../../core/history.js';
import { historyDir, parseHistoryEntry } from '../../core/history.js';
import path from 'node:path';
import { buildSpecGraph } from '../../core/spec-graph.js';
import type { SpecGuardConfig } from '../../core/types.js';
import type { Exec } from './types.js';

type FindingGone = NonNullable<AutoMergeInput['findingGone']>;
type IntentApproved = NonNullable<AutoMergeInput['intentApproved']>;
type Texts = NonNullable<AutoMergeInput['lockfiles']>;

/**
 * `remaining` is every advisory the re-detection reported at `commit`. Nothing when the re-detection did not run
 * to completion (a detector was missing or failed): an empty list would read as "gone".
 */
export function findingGoneFrom(redetected: { advisories: Advisory[]; complete: boolean; sources?: string[] } | undefined, commit: string): FindingGone | undefined {
  if (!redetected?.complete) return undefined;
  return { scannedHead: commit, remaining: redetected.advisories.flatMap((a) => [a.id, ...a.aliases]), scannedSources: scannedSources(redetected.sources ?? []) };
}

/** The detector names an advisory's `source` can carry, for each detector the re-scan reports having run. */
export function scannedSources(ran: string[]): string[] {
  const alias: Record<string, string> = { 'go-audit': 'govulncheck', 'poetry-audit': 'pip-audit', 'uv-audit': 'pip-audit' };
  return [...new Set(ran.flatMap((r) => (alias[r] ? [r, alias[r]!] : [r])))];
}

/** The detectors that reported an item's advisories: each advisory's `source`, which is comma-joined after a merge. */
export const sourcesOfAdvisories = (advisories: Advisory[]): string[] => [...new Set(advisories.flatMap((a) => a.source.split(',').map((x) => x.trim()).filter(Boolean)))];

/**
 * Each claim is approved when a `kind: approval` entry names it at the hash it has now. A history entry of any
 * other kind, an agent's included, never counts, because only approval entries are read.
 */
export function intentApprovedFrom(claims: string[], currentHash: (ref: string) => string | undefined, entries: HistoryEntry[]): IntentApproved {
  const index = indexApprovals(approvalsFrom(entries));
  const unapproved = claims.filter((ref) => {
    const hash = currentHash(ref);
    return !hash || !index.find(ref, hash);
  });
  return { claims, unapproved };
}

/** Every claim ref the selected tests carry, once. */
export function claimsOfTests(tests: Array<{ claims: string[] }>): string[] {
  return [...new Set(tests.flatMap((t) => t.claims))].sort();
}

/** The current hash of each claim in the spec tree under `config`, keyed by `specKey#claimId`. */
export async function currentClaimHashes(config: SpecGuardConfig): Promise<(ref: string) => string | undefined> {
  const graph = await buildSpecGraph(config);
  return (ref) => {
    const parsed = parseClaimRef(ref);
    if (!parsed || parsed.repo || parsed.exampleId) return undefined;
    const node = [...graph.nodes.values()].find((n) => n.specKey === parsed.specKey);
    return node ? claimHashOf(node.spec, parsed.claimId) : undefined;
  };
}

/** `intentApproved` for the claims `tests` carry, from `history` (the base branch's committed entries). Nothing when it cannot be worked out. */
export async function intentApprovedFromRepo(config: SpecGuardConfig, tests: Array<{ claims: string[] }>, history: HistoryEntry[] | undefined): Promise<IntentApproved | undefined> {
  if (!history) return undefined;
  try {
    return intentApprovedFrom(claimsOfTests(tests), await currentClaimHashes(config), history);
  } catch {
    return undefined;
  }
}

/** What the gate takes from the base branch's commit: its trust rung and the approval entries it holds. */
export interface BaseFacts {
  baseCommit: string;
  /** The commit the remediation worktree's change sits on. */
  startedFrom?: string;
  /** `remediate.autoMerge.trustRung` in the base commit's `.specguard/config.json`; `none` when it sets none, nothing when the file cannot be read. */
  trustRung?: string;
  /**
   * `remediate.autoMerge` as the base commit commits it, and nothing else. A missing block, a missing or unparseable
   * config, or a field of the wrong type reads as disabled.
   */
  autoMerge: { enabled: boolean; denyPackages?: string[]; allowMinor?: boolean };
  history?: HistoryEntry[];
}

/**
 * Read the facts the gate must not take from the invoking working tree: the base commit is `origin/<base>`, the
 * rung and the approvals are read from that commit with `git show`, and `startedFrom` is the parent of `commit`
 * in the remediation worktree. Nothing at all when the base ref cannot be resolved.
 *
 * Known limit: an approval file's author is not verified, so anyone who can push to the base branch can forge one.
 * A `method: pr` approval is the trustworthy kind, because the pull request review is what puts it on the base branch.
 */
export function baseFactsFrom(git: Exec, gitTop: string, wtDir: string, relRoot: string, config: SpecGuardConfig, base: string, commit: string): BaseFacts | undefined {
  if (!base || base.startsWith('-') || git(['check-ref-format', '--branch', base], gitTop).status !== 0) return undefined;
  const resolved = git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`], gitTop);
  const baseCommit = resolved.stdout.trim();
  if (resolved.status !== 0 || !/^[0-9a-f]{40,64}$/.test(baseCommit)) return undefined;
  // The remote-tracking ref may be stale: the branch on origin must be at the same commit. No fetch is done here.
  const remote = git(['ls-remote', 'origin', `refs/heads/${base}`], gitTop);
  const heads = remote.stdout.split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c.length === 2 && c[1] === `refs/heads/${base}`);
  if (remote.status !== 0 || heads.length !== 1 || heads[0]![0] !== baseCommit) return undefined;
  const parent = git(['rev-parse', '--verify', '--quiet', `${commit}^`], wtDir);
  const facts: BaseFacts = { baseCommit, startedFrom: parent.status === 0 ? parent.stdout.trim() : undefined, autoMerge: { enabled: false } };

  const posix = (p: string): string => p.split(path.sep).join('/');
  const cfgText = git(['show', `${baseCommit}:${posix(path.join(relRoot, '.specguard', 'config.json'))}`], gitTop);
  if (cfgText.status === 0) {
    try {
      const block = (JSON.parse(cfgText.stdout) as { remediate?: { autoMerge?: Record<string, unknown> } } | null)?.remediate?.autoMerge;
      const rung = block?.trustRung;
      facts.trustRung = typeof rung === 'string' ? rung : 'none';
      const deny = block?.denyPackages;
      const denyOk = deny === undefined || (Array.isArray(deny) && deny.every((d) => typeof d === 'string'));
      const minorOk = block?.allowMinor === undefined || typeof block.allowMinor === 'boolean';
      if (block && typeof block === 'object' && denyOk && minorOk) {
        facts.autoMerge = { enabled: block.enabled === true, denyPackages: deny as string[] | undefined, allowMinor: block.allowMinor as boolean | undefined };
      }
    } catch {
      /* unreadable: no rung supplied and auto-merge reads as disabled, so the gate refuses */
    }
  }

  const rel = posix(path.relative(gitTop, historyDir({ ...config, rootDir: path.join(gitTop, relRoot) })));
  const listed = git(['ls-tree', '-r', '--name-only', baseCommit, '--', rel], gitTop);
  if (listed.status === 0) {
    const entries: HistoryEntry[] = [];
    let readable = true;
    for (const file of listed.stdout.split('\n').filter((f) => f.endsWith('.md'))) {
      const text = git(['show', `${baseCommit}:${file}`], gitTop);
      if (text.status !== 0) {
        readable = false;
        break;
      }
      const entry = parseHistoryEntry(text.stdout, file);
      if (entry) entries.push(entry);
    }
    if (readable) facts.history = entries;
  }
  return facts;
}

function textsFromDiff(git: Exec, wtDir: string, baseCommit: string, commit: string, files: string[]): Texts | undefined {
  const out: Texts = [];
  for (const file of files) {
    const before = git(['show', `${baseCommit}:${file}`], wtDir);
    const after = git(['show', `${commit}:${file}`], wtDir);
    if (before.status !== 0 || after.status !== 0) return undefined;
    out.push({ file, before: before.stdout, after: after.stdout });
  }
  return out;
}

/**
 * Before and after text of every changed lockfile, the base text from the base branch commit and the after text from
 * the commit. Nothing when a file cannot be read, and for a JVM manifest, which has no lockfile here.
 */
export function lockfilesFromDiff(git: Exec, wtDir: string, baseCommit: string, commit: string, changedFiles: string[]): Texts | undefined {
  if (changedFiles.some(isJvmManifestFile)) return undefined;
  return textsFromDiff(git, wtDir, baseCommit, commit, changedFiles.filter(isLockfile));
}

/** Before and after text of every changed manifest the gate classifies: not a lockfile, not Maven or Gradle. */
export function manifestsFromDiff(git: Exec, wtDir: string, baseCommit: string, commit: string, changedFiles: string[]): Texts | undefined {
  return textsFromDiff(git, wtDir, baseCommit, commit, changedFiles.filter((f) => isManifestFile(f) && !isLockfile(f) && !isJvmManifestFile(f)));
}
