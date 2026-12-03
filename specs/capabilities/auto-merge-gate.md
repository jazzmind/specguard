---
id: auto-merge-gate
kind: component
title: Auto-merge Gate Inputs
parent: security-and-remediation
value: A remediation pull request merges by itself only when the finding is gone, a person approved the intent the tests protect, nothing new entered the dependency tree, and the repository's trust rung allows that class of change; anything unknown is a refusal.
status: active
sources:
  - "src/core/auto-merge-policy.ts"
  - "src/core/lockfile-packages.ts"
  - "src/pipelines/remediate/index.ts"
  - "src/pipelines/remediate/gate-inputs.ts"
  - "src/core/approvals.ts"
tests:
  - "tests/core/auto-merge-policy.test.ts"
  - "tests/core/lockfile-packages.test.ts"
  - "tests/pipelines/remediate-units.test.ts"
  - "tests/pipelines/gate-intent-lookup.test.ts"
docs:
  - "docs/ci-remediate.md"
history:
  - 2026-12-02-brief-for-request-46-sg-4-four-more-auto
  - 2026-12-03-review-fixes-for-the-auto-merge-gate-inp
  - 2026-12-03-second-review-fixes-for-the-auto-merge-g
  - 2026-12-03-third-review-gh-names-origin-s-repo-exac
---

# Auto-merge Gate Inputs

## Problem & Value
The auto-merge policy today proves that a dependency bump kept every test and proof green. It does not ask whether the advisory it set out to fix is actually gone at the commit that will merge, whether anyone agreed with the requirements those tests protect, whether the lockfile quietly pulled in a package nobody chose, or whether this repository's owners want bot merges at all beyond a global on switch. Each of those is a way a green bump can still be the wrong thing to merge unattended.

This component adds those four facts as explicit inputs to the same pure policy. `remediate` gathers them; the policy refuses when any is absent, unreadable or false, and names the reason in the report and the pull request comment. A trust rung in config lets a repository say which change classes may ever merge by themselves, with the default rung allowing none. No rung, no input and no setting can ever let a new direct dependency, a major bump or a change to CI, workflow or auth configuration merge without a person.

## Users & Journeys
- A maintainer runs `specguard remediate --pr --auto-merge` on a repository whose config sets `trustRung: patch`; a patch bump whose advisory is gone, whose protected claims are approved and whose lockfile adds no package is armed for merge.
- The same run on a repository with no `trustRung` arms nothing, and the pull request comment says the rung is `none`.
- A security reviewer reads the comment on a pull request that was not armed and sees which of the four inputs was missing or false.
- A developer edits a requirement that the bump's tests protect; the next remediation of that package is not armed because the claim is no longer approved at its wording.

## Requirements
- [ ] `AutoMergeInput` takes four optional inputs, `findingGone`, `intentApproved`, `lockfiles` and `trustRung`, and the policy adds one failed reason per input that is `undefined`, so an input the caller did not supply is a refusal and never a pass <!-- claim: missing-input-refuses -->
- [ ] `findingGone` is `{ scannedHead: string; remaining: string[]; scannedSources: string[] }`: the advisory ids still reported when the pull request head commit is scanned again, and the detectors that ran in that re-scan; the policy refuses when `scannedHead` is empty or differs from the shipped commit, when any id of the item's advisories is in `remaining` (ids compared upper-cased on both sides), or when any detector that reported the item (`candidate.advisorySources`, the advisory `source` values) is not in `scannedSources`, and when the item names no detector at all <!-- claim: finding-gone-at-head -->
- [ ] `remediate` supplies `findingGone` from the post-patch re-detection run against the worktree head that was pushed, with the detectors that ran, and when re-detection did not run to completion (a detector was unavailable or failed) it supplies nothing rather than an empty `remaining` list <!-- claim: remediate-supplies-finding-gone -->
- [ ] `intentApproved` is `{ claims: string[]; unapproved: string[] }` where `claims` are the claim refs proven by the tests selected for the affected package; the policy refuses when `claims` is empty or `unapproved` is not empty, and lists up to five unapproved refs <!-- claim: intent-approved-by-claims -->
- [ ] `remediate` builds `intentApproved` by reading the repository's committed approval entries through the approvals reader (`approvalsFrom` and `indexApprovals`) and comparing each selected claim's current hash, so a claim reworded since its approval counts as unapproved, and an agent's own history entry can never make a claim count as approved because only `kind: approval` entries are read <!-- claim: remediate-supplies-intent -->
- [ ] `lockfiles` is the before and after text of every changed lockfile; a lockfile package reader returns the set of package names in `package-lock.json` (v2 and v3 `packages` keys), `pnpm-lock.yaml`, `yarn.lock` (classic and berry), `poetry.lock`, `uv.lock`, `Cargo.lock` and `go.sum`, and reports unreadable for any other file or malformed text <!-- claim: lockfile-package-reader -->
- [ ] The policy refuses when any changed lockfile is missing from `lockfiles`, is unreadable, or whose after-set contains a package name absent from its before-set, naming up to three new packages; a version change of an existing package is not a new package, but an existing name whose source changed (the `resolved` or `resolution` with its version removed) counts as new, and an aliased package is read as the package it installs (npm `name`, yarn `npm:` target, pnpm alias key). A changed manifest that is not a lockfile or a Maven or Gradle file is refused unless a readable lockfile of its own ecosystem in the same directory changed with it, so a manifest bump with no lockfile change never passes; the source is read from `Cargo.lock` and `uv.lock` `source =` and the `[package.source]` table of `poetry.lock` <!-- claim: manifest-needs-lockfile -->
- [ ] `AutoMergeInput.baseCommit` and `startedFrom` are the base branch's commit (`origin/<base>`) and the parent of the shipped commit in the remediation worktree; the policy refuses when either is missing or they differ, so a run built on unpushed local commits is never auto-merged <!-- claim: base-commit-start --> <!-- claim: no-new-transitive -->
- [ ] `remediate` supplies `lockfiles` from the worktree diff for each changed file the manifest allowlist classifies as a lockfile, reading the base text from the base branch commit (`origin/<base>`, not the shipped commit's parent) and the after text from the shipped commit; the same base commit supplies the whole `remediate.autoMerge` block (`enabled`, `denyPackages`, `allowMinor`, `trustRung`; a missing or unparseable block, config or mistyped field reads as disabled), never the invoking working tree, and `origin/<base>` is only trusted when `git ls-remote origin refs/heads/<base>` returns the same commit (no silent fetch; a failed ls-remote or an invalid branch name per `git check-ref-format --branch` refuses). The base branch is the pull request's own base (`shipped.base`), the branch the merge would land on, so its committed config governs the merge; the working tree's `baseBranch` only chooses where the pull request is opened. It also supplies the trust rung (`remediate.autoMerge.trustRung` in its committed `.specguard/config.json`) and the approval entries (its committed history directory), read with `git show`, never from the invoking working tree, and when any of them cannot be read the input is absent and the policy refuses <!-- claim: remediate-supplies-lockfiles -->
- [ ] `trustRung` is read from `remediate.autoMerge.trustRung` by the policy module itself; the accepted values and the change classes each allows are one exported table, the default and any unknown value is `none`, and `none` refuses every change with the reason that the repository's trust rung allows nothing <!-- claim: trust-rung-table -->
- [ ] The policy classifies a change as `patch-bump`, `minor-bump` or `override-pin` (a transitive pinned through overrides or resolutions) from the candidate and the manifest diff, and refuses when the class is not in the configured rung's allowed set; a class that cannot be determined is refused <!-- claim: change-class-within-rung -->
- [ ] No rung allows `new-direct-dependency` (a manifest dependency key that did not exist before), `major-bump`, or a changed file under `.github/workflows/`, `.gitlab-ci.yml`, `Jenkinsfile`, `.circleci/`, `action.yml`, or any path whose basename contains `auth`, `oidc`, `sso` or `credentials`; these are refused before the rung is consulted, and the table has no entry that names them <!-- claim: never-rung-classes -->
- [ ] `remediate.autoMerge.enabled` still defaults to false and the rung defaults to `none`, so a config that sets only one of them arms nothing, and a run without `--auto-merge` never evaluates the four inputs <!-- claim: off-by-default-both -->
- [ ] Every failed reason from the four inputs is written to the run report's `autoMerge.reasons`, posted in the pull request comment and logged, in the same shape as existing reasons, so a reviewer sees all failures at once rather than the first <!-- claim: four-inputs-reported -->

## Scenarios
### Scenario 1: Patch bump merges on rung `patch`
**Steps:**
1. Config has `autoMerge.enabled: true` and `autoMerge.trustRung: patch`; the selected tests prove three approved claims.
2. `remediate --pr --auto-merge` bumps a package by a patch; re-detection at the head reports no advisory; the lockfile changes only that package's version.

**Expected Results:**
- The decision is eligible and auto-merge is armed.
- The report lists no failed reason.

### Scenario 2: One input missing
**Steps:**
1. Same as Scenario 1, but re-detection could not run because the audit tool was missing.

**Expected Results:**
- The decision is not eligible; the reason says the finding was not re-scanned at the head.
- The pull request stays open for a person.

### Scenario 3: A new transitive package
**Steps:**
1. Same as Scenario 1, but the after lockfile contains a package name that the before lockfile did not.

**Expected Results:**
- The decision is not eligible and the reason names the new package.

### Scenario 4: Rung not set
**Steps:**
1. Config has `autoMerge.enabled: true` and no `trustRung`.

**Expected Results:**
- Every change is refused with the reason that the trust rung is `none`.

## Security & Data Considerations
- The four inputs are facts the policy cannot invent: a missing one is a refusal, so a caller that forgets an input narrows, never widens, what merges.
- Known limit: an approval file's author is not verified (no signed-commit check is built). Anyone who can push to the base branch can add an approval, so `method: pr` approvals, put on the base branch by a reviewed pull request, are the trustworthy kind. Approvals are read from the base branch commit, so an uncommitted or unpushed file never counts.
- Approval entries are committed files; anyone with write access can forge one. CI countersigning of approvals is intent-approval's job and is not re-implemented here. The gate reads only `kind: approval` entries and never `history add` entries.
- Lockfile text stays in the worktree; only package names and counts reach the report.
- The never-rung file patterns are a floor under the existing manifest allowlist, not a replacement for it.

## Interfaces
- Config: `remediate.autoMerge.trustRung`: `none` (default) | `patch` | `minor`. Values read by `src/core/auto-merge-policy.ts`; the schema object is passthrough so no change to `config.ts` is needed.
- Types: `AutoMergeInput.findingGone`, `.intentApproved`, `.lockfiles`, `.trustRung`; exported `TRUST_RUNGS` table and `ChangeClass`.
- Module: `src/core/lockfile-packages.ts` exporting `lockfilePackages(file, text): { ok: true; names: Set<string> } | { ok: false; reason: string }`.
- Report: `.specguard/remediation/<runId>.json` `autoMerge.reasons` gains the new reasons; the pull request comment lists them.

## Known Limits (fail closed)
- `go.sum` carries no source, so a swapped Go module source is not detected by the lockfile reader.
- npm and yarn sources are compared after cutting the URL at `/-/`; a registry whose tarball URLs have no `/-/` (GitHub Packages, for example), and an npm entry with no `resolved`, compare by the whole URL or as empty, so a version bump there reads as a changed source and is refused.
- An approval file's author is not verified (see Security).
- The working tree's `baseBranch` can target a side branch; the side branch's own committed config, approvals and required checks then govern that merge, not the default branch's.
- Every gh call for the pull request names `--repo <owner/repo of origin>`; an origin URL that does not parse as owner/repo refuses to open the pull request and refuses to arm auto-merge, so a fork checkout's gh default repository is never used.

## Out of Scope
- Any change to `src/core/jvm-manifest-bump.ts` or the JVM manifest capability; Maven and Gradle have no lockfile here, so a JVM change's lockfile input is absent and refused in this version.
- A fourth rung that allows transitive override pins; `override-pin` is classified but no rung in this version allows it until a person adds one to the table.
- Reading pull request reviews from GitHub as a form of approved intent; this version reads committed approval entries only.
- `Pipfile.lock` and `requirements*.txt` package reading; a change to those files with the gate on is refused as unreadable.
- Defense Command's dependency admission policy (contract C4); when it exists it becomes a fifth input.
- The team server and the GitHub Action.
