/**
 * Compare two sets of findings as multisets.
 *
 * A finding's fingerprint includes an occurrence index, so with two identical hits, removing the first leaves
 * the second with the same fingerprint, and a fingerprint comparison says nothing was fixed. The key here is
 * (detector, ruleId, path, message): counts are compared, never fingerprints, and never line numbers.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */

export interface DiffableFinding {
  detector: string;
  ruleId?: string;
  path?: string;
  message?: string;
  category?: unknown;
}

export interface FindingCount<T extends DiffableFinding = DiffableFinding> {
  key: string;
  finding: T;
  count: number;
}

export interface FindingDiff<T extends DiffableFinding = DiffableFinding> {
  /** Present before, fewer (or none) after: `count` is how many went away. */
  removed: Array<FindingCount<T>>;
  /** Present after, more than before: `count` is how many are new. */
  added: Array<FindingCount<T>>;
  /** Present on both sides: `count` is the smaller of the two counts. */
  unchanged: Array<FindingCount<T>>;
}

export function findingKey(f: DiffableFinding): string {
  return [f.detector, f.ruleId ?? '', f.path ?? '', f.message ?? ''].join('\u0000');
}

function tally<T extends DiffableFinding>(list: readonly T[]): Map<string, FindingCount<T>> {
  const out = new Map<string, FindingCount<T>>();
  for (const f of list) {
    const key = findingKey(f);
    const hit = out.get(key);
    if (hit) hit.count += 1;
    else out.set(key, { key, finding: f, count: 1 });
  }
  return out;
}

export function diffFindings<T extends DiffableFinding>(before: readonly T[], after: readonly T[]): FindingDiff<T> {
  const b = tally(before);
  const a = tally(after);
  const diff: FindingDiff<T> = { removed: [], added: [], unchanged: [] };
  for (const [key, was] of b) {
    const now = a.get(key)?.count ?? 0;
    if (now < was.count) diff.removed.push({ key, finding: was.finding, count: was.count - now });
    if (now > 0) diff.unchanged.push({ key, finding: was.finding, count: Math.min(now, was.count) });
  }
  for (const [key, now] of a) {
    const was = b.get(key)?.count ?? 0;
    if (now.count > was) diff.added.push({ key, finding: now.finding, count: now.count - was });
  }
  return diff;
}

/** True when the target's key occurs at least once less after the change than before it. */
export function targetGone(target: DiffableFinding, before: readonly DiffableFinding[], after: readonly DiffableFinding[]): boolean {
  const key = findingKey(target);
  const count = (list: readonly DiffableFinding[]): number => list.filter((f) => findingKey(f) === key).length;
  return count(after) < count(before);
}
