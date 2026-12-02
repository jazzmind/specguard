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
import { listHistory } from '../../core/history.js';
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
export function findingGoneFrom(redetected: { advisories: Advisory[]; complete: boolean } | undefined, commit: string): FindingGone | undefined {
  if (!redetected?.complete) return undefined;
  return { scannedHead: commit, remaining: redetected.advisories.flatMap((a) => [a.id, ...a.aliases]) };
}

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

/** `intentApproved` for the claims `tests` carry, read from the committed approval entries of `config`'s repository. */
export async function intentApprovedFromRepo(config: SpecGuardConfig, tests: Array<{ claims: string[] }>): Promise<IntentApproved> {
  return intentApprovedFrom(claimsOfTests(tests), await currentClaimHashes(config), listHistory(config));
}

function textsFromDiff(git: Exec, wtDir: string, commit: string, files: string[]): Texts | undefined {
  const out: Texts = [];
  for (const file of files) {
    const before = git(['show', `${commit}^:${file}`], wtDir);
    const after = git(['show', `${commit}:${file}`], wtDir);
    if (before.status !== 0 || after.status !== 0) return undefined;
    out.push({ file, before: before.stdout, after: after.stdout });
  }
  return out;
}

/**
 * Before and after text of every changed lockfile, the base text from the commit's parent and the after text from
 * the commit. Nothing when a file cannot be read, and for a JVM manifest, which has no lockfile here.
 */
export function lockfilesFromDiff(git: Exec, wtDir: string, commit: string, changedFiles: string[]): Texts | undefined {
  if (changedFiles.some(isJvmManifestFile)) return undefined;
  return textsFromDiff(git, wtDir, commit, changedFiles.filter(isLockfile));
}

/** Before and after text of every changed manifest the gate classifies: not a lockfile, not Maven or Gradle. */
export function manifestsFromDiff(git: Exec, wtDir: string, commit: string, changedFiles: string[]): Texts | undefined {
  return textsFromDiff(git, wtDir, commit, changedFiles.filter((f) => isManifestFile(f) && !isLockfile(f) && !isJvmManifestFile(f)));
}
