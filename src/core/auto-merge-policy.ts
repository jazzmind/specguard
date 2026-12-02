/**
 * Which remediation pull requests may be merged without a person: a narrow, conservative rule.
 *
 * Every condition must hold. The policy is pure: `remediate` gathers the facts, this decides, and the
 * decision with every reason is written to the report and the pull request body.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import path from 'node:path';

import type { Verdict } from './behavior-verdict.js';
import { lockfilePackages } from './lockfile-packages.js';
import { classifyJvmManifest, isJvmManifestFile, worstJvmBump, type JvmResult } from './jvm-manifest-bump.js';

/** Files a dependency fix may change and still be auto-merged: manifests and lockfiles, nothing else. */
const MANIFESTS = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
]);

export const isManifestFile = (file: string): boolean => {
  const base = path.posix.basename(file.replace(/\\/g, '/'));
  return MANIFESTS.has(base) || isJvmManifestFile(file) || /^requirements[\w.-]*\.txt$/.test(base);
};

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum']);

export const isLockfile = (file: string): boolean => LOCKFILES.has(path.posix.basename(file.replace(/\\/g, '/')));

/** The classes of change a trust rung can allow. The classes that are never allowed are not in this type. */
export type ChangeClass = 'patch-bump' | 'minor-bump' | 'override-pin';

/** Trust rungs and the change classes each allows. `none`, the default, allows nothing. */
export const TRUST_RUNGS = {
  none: [],
  patch: ['patch-bump'],
  minor: ['patch-bump', 'minor-bump'],
} as const satisfies Record<string, readonly ChangeClass[]>;

export type TrustRung = keyof typeof TRUST_RUNGS;

/** The rung named by a value, or `none` for anything that is not a rung. */
export function resolveTrustRung(value: unknown): TrustRung {
  return typeof value === 'string' && Object.hasOwn(TRUST_RUNGS, value) ? (value as TrustRung) : 'none';
}

/** The rung in `remediate.autoMerge`; `none` when it is absent or unknown. */
export const trustRungFromConfig = (autoMerge: object | undefined): TrustRung => resolveTrustRung((autoMerge as { trustRung?: unknown } | undefined)?.trustRung);

/** CI, workflow and auth files: a change to one is never merged without a person, at any rung. */
export function isNeverRungFile(file: string): boolean {
  const f = file.replace(/\\/g, '/');
  const base = path.posix.basename(f);
  return (
    /(^|\/)\.github\/workflows\//.test(f) ||
    /(^|\/)\.circleci\//.test(f) ||
    ['.gitlab-ci.yml', 'Jenkinsfile', 'action.yml'].includes(base) ||
    /auth|oidc|sso|credentials/i.test(base)
  );
}

const pep508Name = (s: string): string | undefined => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(s)?.[1]?.toLowerCase().replace(/[-_.]+/g, '-');

/** Dependency names a manifest declares directly; undefined for a manifest this gate cannot read. */
export function manifestDependencies(file: string, text: string): Set<string> | undefined {
  const out = new Set<string>();
  switch (path.posix.basename(file.replace(/\\/g, '/'))) {
    case 'package.json': {
      let o: unknown;
      try {
        o = JSON.parse(text);
      } catch {
        return undefined;
      }
      if (!o || typeof o !== 'object') return undefined;
      for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const m = (o as Record<string, unknown>)[k];
        if (m && typeof m === 'object') for (const name of Object.keys(m)) out.add(name);
      }
      return out;
    }
    case 'go.mod':
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(?:require\s+)?(\S+)\s+v\d\S*/.exec(line);
        if (m && !/^(module|go|replace|exclude|retract|toolchain)$/.test(m[1]!)) out.add(m[1]!);
      }
      return out;
    case 'Cargo.toml': {
      let deps = false;
      for (const line of text.split(/\r?\n/)) {
        const h = /^\s*\[([^\]]+)\]\s*$/.exec(line);
        if (h) {
          const t = /(?:^|\.)(?:dev-|build-)?dependencies(?:\.([\w-]+))?$/.exec(h[1]!);
          deps = t !== null;
          if (t?.[1]) out.add(t[1]);
          continue;
        }
        const k = deps ? /^\s*([\w-]+)\s*=/.exec(line) : null;
        if (k) out.add(k[1]!);
      }
      return out;
    }
    case 'pyproject.toml': {
      let section = '';
      let inArray = false;
      for (const line of text.split(/\r?\n/)) {
        const h = /^\s*\[([^\]]+)\]\s*$/.exec(line);
        if (h) {
          section = h[1]!;
          inArray = false;
          continue;
        }
        const poetry = /^tool\.poetry\.(?:group\.[\w-]+\.)?(?:dev-)?dependencies$/.test(section);
        const pep621 = section === 'project' || section === 'project.optional-dependencies' || section === 'dependency-groups';
        if (poetry) {
          const k = /^\s*([\w.-]+)\s*=/.exec(line);
          if (k && k[1] !== 'python') out.add(pep508Name(k[1]!) ?? k[1]!);
        } else if (pep621) {
          if (!inArray && /^\s*(?:dependencies|[\w-]+)\s*=\s*\[/.test(line) && (section !== 'project' || /^\s*dependencies\s*=/.test(line))) inArray = true;
          else if (!inArray) continue;
          for (const s of line.matchAll(/"([^"]+)"|'([^']+)'/g)) {
            const n = pep508Name(s[1] ?? s[2] ?? '');
            if (n) out.add(n);
          }
          if (inArray && /\]\s*$/.test(line.replace(/#.*$/, ''))) inArray = false;
        }
      }
      return out;
    }
    default:
      return undefined;
  }
}

export interface AutoMergeInput {
  /** `remediate.autoMerge.enabled` in the config. */
  configEnabled: boolean;
  /** `--auto-merge` on the command line. */
  flag: boolean;
  changeType: 'dependency' | 'code';
  /** Repo-relative paths the change touches. */
  changedFiles: string[];
  candidate: {
    package: string;
    fromVersion: string;
    toVersion: string;
    bump: 'patch' | 'minor' | 'major' | 'unknown';
    /** `override` pins a transitive dependency. */
    mode?: 'direct' | 'override';
    /** Every id the item's advisories go by: the re-scan must report none of them. */
    advisoryIds?: string[];
  };
  /** The commit that will merge. The re-scan must have run at this commit. */
  shippedHead?: string;
  /** The advisory ids still reported when `scannedHead` was scanned again. Undefined when the re-scan did not run. */
  findingGone?: { scannedHead: string; remaining: string[] };
  /** The claims proven by the selected tests, and those not approved at their current wording. */
  intentApproved?: { claims: string[]; unapproved: string[] };
  /** Before and after text of every changed lockfile. */
  lockfiles?: Array<{ file: string; before: string; after: string }>;
  /** Before and after text of every changed manifest that is not a lockfile or a Maven or Gradle file. */
  manifests?: Array<{ file: string; before: string; after: string }>;
  /** `remediate.autoMerge.trustRung`; anything but a known rung allows nothing. */
  trustRung?: string;
  /** Before and after text of each changed Maven or Gradle manifest. A changed JVM manifest without it is refused. */
  jvmManifests?: Array<{ file: string; before: string; after: string }>;
  /** Packages that are never auto-merged. */
  denyPackages?: string[];
  /** Allow minor bumps at version 1.0 or later. Default true; patch is always allowed. */
  allowMinor?: boolean;
  verdict: Verdict;
  /** Reasons the verdict was not clean (empty for PRESERVED). */
  verdictReasons: string[];
  /** Tests selected for the affected package. */
  selectedTests: number;
  /** Claims whose evidence in some layer was proven before the change and was not proven again after it. */
  layersNotReproven: Array<{ claim: string; layers: string[] }>;
  risk: 'low' | 'medium' | 'high';
  /** The breaking-change analysis said the update breaks something. */
  breaking: boolean;
}

export interface AutoMergeDecision {
  eligible: boolean;
  /** Each rule that failed, as a sentence. Empty when eligible. */
  failed: string[];
}

/** The major component of a version like `1.2.3`, `v2.0.0-beta.1` or `3`. Undefined when unreadable. */
export function majorOf(version: string): number | undefined {
  const m = /^v?(\d+)/.exec(version.trim());
  return m ? Number(m[1]) : undefined;
}

const BUMP_RANK = { patch: 1, minor: 2, major: 3, unknown: 4 } as const;

export function autoMergeDecision(i: AutoMergeInput): AutoMergeDecision {
  const failed: string[] = [];
  const no = (why: string): void => void failed.push(why);

  if (!i.configEnabled) no('auto-merge is not enabled in .specguard/config.json (remediate.autoMerge.enabled)');
  if (!i.flag) no('--auto-merge was not given');
  if (i.changeType !== 'dependency') no('only dependency fixes are auto-merged; a code fix always goes to a person');

  const outside = i.changedFiles.filter((f) => !isManifestFile(f));
  if (i.changedFiles.length === 0) no('the change touches no files');
  if (outside.length > 0) no(`the change touches files other than manifests and lockfiles: ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ', ...' : ''}`);

  const jvmResults: JvmResult[] = [];
  for (const f of i.changedFiles.filter(isJvmManifestFile)) {
    const t = (i.jvmManifests ?? []).find((m) => m.file === f);
    if (t) jvmResults.push(classifyJvmManifest(f, t.before, t.after));
    else no(`${f}: manifest text not supplied, so its version change cannot be read`);
  }
  const jvm = jvmResults.length > 0 ? worstJvmBump(jvmResults) : undefined;
  for (const r of jvm?.reasons ?? []) no(r);
  const { package: pkg, toVersion } = i.candidate;
  // The manifest diff must bump the package the candidate is for, not some other one.
  if (jvm && !jvmResults.some((r) => r.changes.some((ch) => ch.package === pkg))) no(`the manifest diff does not bump ${pkg}, the candidate's package`);
  // The worse of the candidate's bump and what the manifests show.
  const bump = jvm && BUMP_RANK[jvm.bump] > BUMP_RANK[i.candidate.bump] ? jvm.bump : i.candidate.bump;
  if (bump === 'major' || bump === 'unknown') no(`a ${bump} version bump is not auto-merged`);
  if (bump === 'minor') {
    if (i.allowMinor === false) no('minor bumps are turned off (remediate.autoMerge.allowMinor)');
    const major = majorOf(toVersion);
    if (major === undefined || major < 1) no(`a minor bump to ${toVersion} is not auto-merged below version 1.0 (0.x minors may break)`);
  }
  for (const ch of jvmResults.flatMap((r) => r.changes)) {
    if (ch.bump === 'minor' && (majorOf(ch.to) ?? 0) < 1) no(`a minor bump of ${ch.package} to ${ch.to} is not auto-merged below version 1.0 (0.x minors may break)`);
    if (ch.package !== pkg && (i.denyPackages ?? []).includes(ch.package)) no(`${ch.package} is on remediate.autoMerge.denyPackages`);
  }
  if ((i.denyPackages ?? []).includes(pkg)) no(`${pkg} is on remediate.autoMerge.denyPackages`);

  if (i.verdict !== 'PRESERVED') no(`the behaviour verdict is ${i.verdict}, not PRESERVED`);
  for (const r of i.verdictReasons) no(`verdict reason: ${r}`);
  if (i.selectedTests < 1) no('no test was selected for the affected package');
  for (const l of i.layersNotReproven.slice(0, 5)) no(`${l.claim} was proven in ${l.layers.join(', ')} before the change and not after it`);
  if (i.layersNotReproven.length > 5) no(`${i.layersNotReproven.length - 5} more claim(s) were not re-proven in a layer`);

  // The four gate inputs. Each is a refusal when it was not supplied.
  for (const f of i.changedFiles.filter(isNeverRungFile)) no(`${f} is a CI, workflow or authentication file, which no trust rung lets merge without a person`);

  if (!i.findingGone) no('findingGone not supplied: the advisory was not re-scanned at the pull request head');
  else {
    const { scannedHead, remaining } = i.findingGone;
    if (!scannedHead || scannedHead !== i.shippedHead) no(`the advisory was re-scanned at ${scannedHead || 'no commit'}, not at the shipped commit ${i.shippedHead ?? 'unknown'}`);
    const ids = i.candidate.advisoryIds ?? [];
    if (ids.length === 0) no('the item names no advisory id to look for in the re-scan');
    const still = ids.filter((id) => remaining.includes(id));
    if (still.length > 0) no(`${still.join(', ')} is still reported when the pull request head is scanned again`);
  }

  if (!i.intentApproved) no('intentApproved not supplied: the claims the selected tests protect were not checked for approval');
  else {
    const { claims, unapproved } = i.intentApproved;
    if (claims.length === 0) no('the selected tests prove no claim, so there is no approved intent to rely on');
    if (unapproved.length > 0) no(`claims not approved at their current wording: ${unapproved.slice(0, 5).join(', ')}${unapproved.length > 5 ? `, and ${unapproved.length - 5} more` : ''}`);
  }

  if (!i.lockfiles) no('lockfiles not supplied: a new transitive package cannot be ruled out');
  else {
    for (const f of i.changedFiles.filter(isLockfile)) {
      const t = i.lockfiles.find((l) => l.file === f);
      if (!t) {
        no(`${f}: the lockfile is missing from the lockfile input`);
        continue;
      }
      const before = lockfilePackages(f, t.before);
      const after = lockfilePackages(f, t.after);
      if (!before.ok || !after.ok) {
        no(`${f}: lockfile unreadable (${!before.ok ? before.reason : !after.ok ? after.reason : ''})`);
        continue;
      }
      const added = [...after.names].filter((n) => !before.names.has(n));
      if (added.length > 0) no(`${f} adds ${added.length} package(s) nobody chose: ${added.slice(0, 3).join(', ')}${added.length > 3 ? ', ...' : ''}`);
    }
  }

  // The class of change. A class that cannot be read is a refusal, and the never-rung classes are refused before the rung.
  let undetermined = false;
  for (const f of i.changedFiles.filter((x) => isManifestFile(x) && !isLockfile(x) && !isJvmManifestFile(x))) {
    const t = (i.manifests ?? []).find((m) => m.file === f);
    const before = t && manifestDependencies(f, t.before);
    const after = t && manifestDependencies(f, t.after);
    if (!before || !after) {
      no(`the change class cannot be determined: ${f} was not read as a manifest`);
      undetermined = true;
      continue;
    }
    const added = [...after].filter((n) => !before.has(n));
    if (added.length > 0) no(`${f} adds a new direct dependency (${added.slice(0, 3).join(', ')}), which no trust rung lets merge without a person`);
  }
  const cls: ChangeClass | undefined = bump === 'patch' || bump === 'minor' ? (i.candidate.mode === 'override' ? 'override-pin' : bump === 'patch' ? 'patch-bump' : 'minor-bump') : undefined;
  if (bump === 'unknown') no('the change class cannot be determined: the version bump is unknown');
  if (i.trustRung === undefined) no('trustRung not supplied: the repository\'s trust rung was not read');
  else {
    const rung = resolveTrustRung(i.trustRung);
    const allowed: readonly ChangeClass[] = TRUST_RUNGS[rung];
    if (rung === 'none') no('the repository\'s trust rung allows nothing (remediate.autoMerge.trustRung is none)');
    else if (cls && !undetermined && !allowed.includes(cls)) no(`a ${cls} change is not allowed by trust rung ${rung}`);
  }

  if (i.risk !== 'low') no(`risk is ${i.risk}, not low`);
  if (i.breaking) no('the breaking-change analysis flagged this update');

  return { eligible: failed.length === 0, failed };
}

/**
 * Whether a protection answer from `gh api .../protection/required_status_checks` means the base branch makes
 * checks mandatory. Auto-merge on a branch with no required checks merges the moment the PR exists.
 */
export function hasRequiredChecks(json: string): boolean {
  try {
    const o = JSON.parse(json) as { contexts?: unknown[]; checks?: unknown[] };
    return (Array.isArray(o.contexts) && o.contexts.length > 0) || (Array.isArray(o.checks) && o.checks.length > 0);
  } catch {
    return false;
  }
}
