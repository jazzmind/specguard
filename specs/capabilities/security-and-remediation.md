---
id: security-and-remediation
kind: capability
title: Security Scanning and Remediation
parent: system
value: Security and risk teams find flaws in code, dependencies, secrets and the specs themselves, and get fixes proposed with proof that behaviour was preserved, in a form other systems can automate.
status: active
sources:
  - "src/core/state/plan-store.ts"
  - "src/pipelines/security.ts"
  - "src/pipelines/remediate/**"
  - "src/adapters/docker.ts"
  - "src/adapters/npm-audit.ts"
  - "src/adapters/pip-audit.ts"
  - "src/adapters/depcheck.ts"
  - "src/core/advisory.ts"
  - "src/core/behavior-verdict.ts"
  - "src/core/plan-writer.ts"
  - "src/core/ecosystems/**"
  - "src/cli/commands/security.ts"
  - "src/cli/commands/remediate.ts"
  - "src/core/remediation-schema.ts"
  - "src/core/git-scope.ts"
  - "src/core/fixer-trust.ts"
  - "src/core/llm-endpoint-trust.ts"
  - "src/core/untrusted-repo.ts"
  - "src/pipelines/remediate/suppression.ts"
  - "src/pipelines/security-scan.ts"
  - "src/pipelines/security-fix.ts"
  - "src/pipelines/security-plan.ts"
  - "src/core/auto-merge-policy.ts"
  - "src/core/sarif.ts"
  - "src/core/finding-taxonomy.ts"
  - "src/core/finding-diff.ts"
  - "src/pipelines/remediate/rescan.ts"
  - "src/pipelines/security-triage.ts"
  - "src/core/semgrep-config.ts"
  - "src/core/semgrep-rule-hints.ts"
tests:
  - "tests/pipelines/security.test.ts"
  - "tests/core/finding-taxonomy.test.ts"
  - "tests/pipelines/security-audit.test.ts"
  - "tests/pipelines/remediate-e2e.test.ts"
  - "tests/pipelines/remediate-units.test.ts"
  - "tests/core/advisory.test.ts"
  - "tests/core/behavior-verdict.test.ts"
  - "tests/core/ecosystems.test.ts"
  - "tests/adapters/docker.test.ts"
  - "tests/adapters/npm-audit.test.ts"
  - "tests/adapters/python-adapters.test.ts"
  - "tests/pipelines/security-scan.test.ts"
  - "tests/pipelines/security-plan.test.ts"
  - "tests/pipelines/finding-links.test.ts"
  - "tests/pipelines/claude-code-fix.test.ts"
  - "tests/pipelines/security-verify.test.ts"
  - "tests/pipelines/security-triage.test.ts"
  - "tests/pipelines/claude-code-harden.test.ts"
  - "tests/core/fixer-trust.test.ts"
  - "tests/core/harden2.test.ts"
  - "tests/pipelines/harden2.test.ts"
  - "tests/pipelines/h-e2e-bugs.test.ts"
docs:
  - "README.md"
  - "docs/guide/reference/security-and-remediation.md"
  - "docs/ci-remediate.md"
  - "docs/examples/**"
  - "schemas/remediation-plan.v1.json"
history:
  - 2026-10-15-functional-specs-and-four-pillars
  - 2026-10-22-0-3-phase-3-test-layers-and-ci
  - 2026-10-22-0-3-phase-4-app-repair-loop-and-auto-mer
  - 2026-10-22-security-hardening-from-audit-sast-and-p
  - 2026-10-22-header-role-fix-and-spec-level-security
  - 2026-10-22-security-vuln-ignore-json-suppression-fi
  - 2026-10-22-security-spec-review-findings-containing
  - 2026-10-22-extension-runs-the-cli-under-the-host-ex
  - 2026-10-27-keep-runtime-activity-logging-out-of-com
  - 2026-11-25-finding-links-on-remediation-commits
  - 2026-11-25-a-shipped-fix-names-only-its-own-finding
  - 2026-11-25-a-fix-is-linked-by-the-same-key-the-reme
  - 2026-12-03-finding-category-and-cwe-classification
  - 2026-12-03-claude-code-headless-as-an-optional-code
  - 2026-12-03-fix-verification-evidence-and-plan-diff
  - 2026-12-03-llm-triage-before-fixing
  - 2026-12-03-harden-the-agent-fixer-untrusted-reposit
  - 2026-12-03-second-hardening-pass-env-files-in-repo
  - 2026-12-03-fixes-from-the-first-end-to-end-harness
  - 2026-12-03-retry-a-rejected-code-fix-once-with-dete
  - 2026-12-03-review-required-for-fixes-that-pass-only
  - 2026-12-03-cut-an-over-long-triage-rationale-instea
  - 2026-12-03-select-tests-for-code-fixes-by-reverse-i
---

# Security Scanning and Remediation

## Problem & Value
Security review usually looks only at code. Many serious flaws are really missing or wrong requirements: an endpoint that never said who may call it, a data field nobody classified, a rate limit nobody specified. At the same time, vulnerable dependencies pile up because upgrading them is risky: nobody knows whether the upgrade changes behaviour, so the work is postponed. Findings arrive in a dozen tool-specific formats and fix plans are ad hoc, so no other system (a ticket tracker, a remediation bot, a dashboard) can reliably consume them.

This capability finds security problems in code, dependencies, secrets and the specs themselves. It turns the findings into fixes that are proven safe: a vulnerable dependency or code finding is patched in a throwaway copy of the repo, the project's own tests and the proof ledger are compared before and after, and the change is proposed with a PRESERVED, CHANGED or INCONCLUSIVE behaviour verdict. A person always merges. It also publishes one stable remediation plan format so that other systems can read plans and report progress back.

## Users & Journeys
- A developer runs `specguard security --all --with-sast` to get OWASP-annotated security test stubs for each spec, plus Semgrep findings and a dependency audit, and sees exit code 5 when real findings exist.
- A CI pipeline runs `specguard remediate --scan-only` on a schedule and fails when advisories at or above a severity threshold remain.
- A maintainer runs `specguard remediate --pr` and receives one branch and pull request per advisory group, each with a behaviour verdict and an evidence report, and merges the PRESERVED ones, except the narrow class of dependency fixes the auto-merge policy merges for them.
- A reviewer reads the evidence report for a CHANGED verdict to see exactly which previously passing test or proven claim regressed.
- A security engineer runs `security scan` and gets code, dependency, secret and spec-level findings in one plan that an external tracker ingests, and marks items fixed through `security plan set-status`.

## Requirements
- [ ] `security` generates OWASP-annotated vitest security test stubs from a spec's security notes and its source module, for one spec (`--spec`) or all specs (`--all`); each generated test carries an `// OWASP A0X: <category>` comment, accidental Markdown fences are removed, an existing security test file is never overwritten (the spec is reported as skipped), and an LLM failure for one spec is recorded as failed without stopping the others <!-- claim: owasp-test-stubs -->
- [ ] `security --with-sast` runs Semgrep in a Docker container over each app's repo and the language-appropriate dependency audit (npm or pip); when Docker, Semgrep or the audit tool is unavailable it logs a warning and continues with zero findings instead of failing <!-- claim: sast-degrades-gracefully -->
- [ ] Real SAST or audit findings are summarised into the LLM prompt so generated stubs target concrete issues; `security` exits 5 only when real findings exist (generating stubs alone exits 0) and writes a structured report to `.specguard/security.json` with every finding, counts by severity and one row per spec handled, a report failure never changing the outcome <!-- claim: security-exit-and-report -->
- [ ] `remediate` detects dependency advisories through the ecosystem's native audit and OSV, Semgrep findings and gitleaks secrets; advisories are merged across tools by id or alias keeping the highest severity, suppressed by an ignore file with expiry dates, sorted deterministically and filtered by a minimum severity (default high) <!-- claim: unified-detection -->
- [ ] `remediate --scan-only` changes nothing and exits 5 when any advisory remains after suppression and thresholding, otherwise 0; secrets are only ever reported, never auto-fixed <!-- claim: scan-only-and-secrets -->
- [ ] A remediation run refuses a dirty working tree and a fresh lock, does all work in a temporary git worktree and never touches the user's working tree, and rolling back removes the worktree and branch <!-- claim: worktree-isolation -->
- [ ] The baseline runs the tests twice to quarantine flaky tests, snapshots the proof ledger, and a baseline that is not green ends the run with exit 11 before any patch is applied <!-- claim: green-baseline-required -->
- [ ] The planner chooses the smallest fixing version (patch over minor, major only with `--allow-major`), changes only manifests and lockfiles for a dependency bump or only the files named in a code finding, and aborts and rolls back on any other changed file <!-- claim: minimal-write-allowlist -->
- [ ] After patching, the install, build, typecheck and tests run (claim-tagged tests for the affected specs first, then the full suite), the detector runs again, and heal is never run in rewrite mode so no test file is modified <!-- claim: verify-after-patch -->
- [ ] The behaviour verdict compares proof-ledger results before and after: it is CHANGED when a baseline-passing test fails or vanishes, a proven claim drops, claim or test counts fall, an advisory remains or a new one appears, or build or typecheck is red; INCONCLUSIVE when output is unparseable, no tests were selected or proofs were not re-proven; otherwise PRESERVED, with CHANGED beating INCONCLUSIVE beating PRESERVED <!-- claim: behaviour-verdict -->
- [ ] Remediation runs use one branch per advisory group named `specguard/remediate/<id>`, skip advisories whose branch or PR already exists, and write the plan, diffs, selected tests, verdict and evidence to `.specguard/remediation/<runId>.json` with a markdown pull request body <!-- claim: branch-and-evidence -->
- [ ] Without `--pr` nothing is pushed; with `--pr` the branch is pushed and a pull request opened (normal for PRESERVED, draft for CHANGED or INCONCLUSIVE); `--dry-run` leaves no branch, push, PR or report in the user's tree; nothing is merged unless the auto-merge policy below allows it, and `ship` itself never merges <!-- claim: pr-modes-no-merge -->
- [ ] `remediate` exits 8 for PRESERVED, 9 for CHANGED, 10 for INCONCLUSIVE and 11 for a setup or baseline error, and a missing external tool is reported by name as a warning rather than a raw error <!-- claim: remediate-exit-codes -->
- [ ] `security scan` runs the dependency-advisory, Semgrep and gitleaks detectors that `remediate` uses, as one detector set whose results share one finding shape; the older `security --with-sast` command remains for CI gates, and the retired `deps` gate is an alias of it <!-- claim: unified-scan -->
- [ ] `security scan` also performs a spec-level review per capability, flagging missing authorization or data-classification requirements, unspecified abuse cases or rate limits, contradictory requirements, interfaces with no owning claim, and code findings that reveal a spec gap; each finding has a type of spec, code, dependency or secret <!-- claim: spec-review -->
- [ ] Scans emit a `RemediationPlan` validated by one Zod schema and published as JSON Schema at `schemas/remediation-plan.v1.json`; each item carries finding references, severity, capability and claim links, the workspace unit when the project has a manifest, affected files, a change type (code, spec, dependency or config), the claims that must stay proven, an optional external reference, and a status that moves open, planned, in-progress, fixed, then verified or wont-fix <!-- claim: remediation-plan -->
- [ ] Plans are stored at `.specguard/security/plans/<id>.json`, served by the documentation API, and updated by other systems with `security plan set-status`; `security fix` executes plan items through the remediate executor and updates their status <!-- claim: plan-lifecycle -->
- [ ] A plan item's id is stable across scans (derived from what was found), so a later scan keeps its status, history and external reference; an item marked fixed or verified that the scanner reports again is reopened with a note; an unresolved item no longer detected is closed as fixed with the note "no longer detected" only when a detector that could have seen it ran at a severity floor covering it (a missing detector, a raised floor, an `--app` filter or a failed model review closes nothing, and spec findings are never closed by silence), a plan that cannot be read stops the scan instead of dropping every status, and items already closed and gone are dropped <!-- claim: plan-carry-over -->
- [ ] `security plan set-status` enforces the lifecycle: any state can be reopened, verified is reachable only from fixed, an unknown status, plan or item is rejected, and a stored plan that does not match the schema is never trusted; plans live behind one store interface (files by default) that serialises concurrent updates, and an update may carry the item version the caller last saw (the count of its recorded status changes), in which case a changed item is refused as a conflict and nothing is written <!-- claim: plan-transitions -->
- [ ] Resolving a spec-level item records a requirement-history decision against its capability, once <!-- claim: spec-fix-history -->
- [ ] A secret finding records only its rule and location, never the detector's message, so a plan can be handed to another system without carrying the secret <!-- claim: plan-no-secret-values -->
- [ ] `security fix` runs the remediation executor once for the selected dependency and code items, moves each item by what happened to its branch (preserved: fixed; changed: in-progress with the verdict; failed: open; skipped: planned; not attempted: open), records the branch in the item's history, re-reads the plan before writing so a status or external reference a tracker set meanwhile is kept, restores the items if the run crashes, and never patches spec or secret items <!-- claim: security-fix-statuses -->
- [ ] When `security fix` ships a fix, that commit and pull request name only the findings that fix resolves, so another system can link them to the finding. The id is `sg:<owner>/<repo>:<fingerprint>`. `<owner>/<repo>` is read from the repository's `origin` remote and lower-cased. The forms read are `git@host:owner/repo.git`, `https://host/owner/repo`, and `ssh://git@host/owner/repo.git` with or without a port (`ssh://git@host:22/owner/repo.git`), each with or without a trailing `.git`. An owner or repo segment of `.` or `..` is not read. `<fingerprint>` is that plan item's `fingerprint`, and it is kept only when it matches `^[0-9a-f]{6,64}$`. A malformed fingerprint is dropped, and one log line says an id was dropped, without the value. `security fix` passes each id to the remediate executor under a key both sides compute with one function, from the same fields the executor uses to make an item. For a dependency that key is the repository, the ecosystem, the package and the advisory id. For a code finding it is the rule, the file and the line that separates two hits of one rule in one file. The executor selects the ids for the item it is shipping. One package bump that clears several advisories for that same package in that same repository names each of them. A key shared by more than one plan item, or by more than one fix, is not a match: that fix gets no trailer and no block, and one log line says a finding link was left off. That commit message ends with a blank line and one `Resolves-Finding: <id>` trailer per finding it resolves, and that pull request body ends with a `<!-- finding-links` block whose next line is a JSON array of those same ids. A fix for something that is not in the plan, and a failed or skipped item, gets no trailer and no block, and its id is not written on a fix that does ship. With no id (a plain `remediate`, or an app repair) the commit message and body are unchanged. When `origin` cannot be read or does not parse, the fix still ships, with no trailer and no block, and one log line says why. At most 50 ids are written, in a stable order, with no duplicates <!-- claim: finding-links -->
- [ ] After a code fix, `remediate` re-runs Semgrep and gitleaks on the patched worktree and compares findings as multisets keyed by detector, rule, path and message (never fingerprints, which carry an occurrence index and survive removal of a duplicate); the item report carries `findingDelta` (`targetGone`: the target's count fell by at least one; `newFindings`; `detectorsRun`), any new finding, a secret included, makes the verdict CHANGED, and a code fix installs the project's dependencies in its worktree first so the patched tests can run <!-- claim: fix-rescan-delta -->
- [ ] A detector that is missing or fails on the patched tree (gitleaks not installed, Semgrep unavailable) produces a warning and is left out of `detectorsRun`, so its silence is never read as a pass; the secret scan keeps `--redact` and no secret value is copied into a report or plan <!-- claim: fix-rescan-secrets -->
- [ ] `security fix` attaches `evidence` to the `fixed` status change of a plan item (`runId`, `branch`, `commit`, `verdict`, `testsBefore`, `testsAfter`, `findingDelta`, `report`: the path of the remediation evidence JSON); the field is optional, so plans written before it still validate and the schema stays version 1. With `--verify` an item moves on to `verified` only when the verdict is PRESERVED, the target is gone, no new finding appeared, Semgrep and gitleaks (or, for a dependency, the advisory detector) ran, and at least one test was selected for the change; otherwise it stays `fixed` and the note says why. Without `--verify` behaviour is unchanged <!-- claim: fix-verification-evidence -->
- [ ] `security plan diff <planA> <planB> [--json]` compares the findings of two plans as multisets keyed by detector, rule, path and message and lists what was added, removed and unchanged with the weakness category when present, always exiting 0 for a readable pair. The `--json` result carries the stable machine format under `planDiff`: `{ version: 1, planA, planB, added, removed, unchanged, counts: { added, removed, unchanged } }`, each entry `{ detector, ruleId?, path?, message, count, category?, items }` (`items`: ids of the plan items carrying it) <!-- claim: plan-diff -->
- [ ] `security fix --item <id>` fixes one plan item, so a caller can fix items one at a time <!-- claim: security-fix-item -->
- [ ] `--item` (and `--triaged`) narrow the executor itself: `security fix` passes only the selected items' remediation ids (an advisory id, or `semgrep:<rule>@<path>:<line>`), and remediate plans only those findings while detection and the re-scan baseline still see everything, so another finding at or above the threshold never gets a branch and the finding delta stays meaningful <!-- claim: item-narrows -->
- [ ] Remediate's clean-tree check ignores the state SpecGuard itself writes before it (`.specguard/security/` plans and SARIF, `.specguard/evidence/`, `.specguard/llm-usage.json`, `.specguard/remediation/`, `.specguard/runs/`, the lock), so `security fix` right after `security scan` does not fail on its own plan; any other uncommitted change, source files included, still blocks <!-- claim: own-state-clean -->
- [ ] The `x-specguard-run` gateway label of fix-phase calls (the agent's `ANTHROPIC_CUSTOM_HEADERS` and every in-process call) is the operator's run label when there is one (`run=` in `SPECGUARD_LLM_LABELS` or `SPECGUARD_RUN_ID`, from the real environment) and SpecGuard's own `rem-...` run id otherwise; the internal id always travels as `x-specguard-remediation` (`remediation` in `CallLabels`), so the gateway logs of one harness run do not split <!-- claim: run-label -->
- [ ] Secrets are never auto-fixed by category, not only by detector: a plan item whose type is `secret`, whose class (or a finding's class) is `secrets` (a Semgrep hardcoded-credential rule), or that has a gitleaks finding is skipped by triage (reported, never fixable), refused by `security fix` even if an earlier triage marked it fixable, and refused by remediate's own planning; a code item in a file that also holds a gitleaks finding is refused the same way <!-- claim: secrets-category -->
- [ ] The Semgrep rule sets are configurable: `security.semgrep.configs` (default `["auto"]`) or the operator's `SPECGUARD_SEMGREP_CONFIGS` (comma list, real environment only, wins). An entry is a registry id (`auto`, `p/<ruleset>`, `r/<rule>`) or a local rule file or directory; URLs and anything else are an error rather than a silent fallback. Local paths of an in-repository (untrusted) config must stay inside the repository with no symbolic link on any component; the env variable and a trusted config may name any path. The detection and the re-scan of a fix resolve the same list (against the user's repository, not the patched worktree), so finding deltas compare like with like; pin the rule sets (and the Semgrep image tag) for reproducible grading <!-- claim: semgrep-configs -->
- [ ] `security plan diff <a> <b>` takes plan ids, `latest`, or the path (absolute or relative to the working directory) of an existing `.json` file, which is validated against the plan schema; an invalid or unreadable file is an error that names it <!-- claim: plan-diff-files -->
- [ ] Exit codes: `security scan` exits 5 when unresolved items remain in the plan (0 when none do, 1 for a setup error), which `--help` states; `security triage` exits 0 whenever it ran, even if some items failed (each is listed and stays `open`), and is non-zero only for a setup error, no model configured, an exhausted budget, host-agent work pending, or when every item failed (the model is unreachable or misconfigured, so nothing was triaged) <!-- claim: triage-exit -->
- [ ] A code fix that verification rejects is retried once with the reason, bounded by `remediate.maxFixAttempts` (1 to 3, default 2, so one retry; 1 disables it; not trust-sensitive): only when the verdict is CHANGED and every reason is `advisory-unresolved` or `test-regressed`, never for a new finding, suppression marker, build or typecheck failure, out-of-scope edit or error. The fixer runs again on the same worktree with `feedback` (attempt number, the reasons, the findings still reported, and rule hints), then the same change-set checks, verification and suppression check run, and the last attempt's verdict is kept; a retry that changes nothing keeps the first verdict. The item report records `attempts` (verdict and reason kinds each). Everything that came from a detector, test run or rule file is fenced as untrusted in both fixers' prompts, which also say the change must make the detector stop reporting without suppression comments and that a test asserting the insecure behaviour means NOT_FIXABLE. Rule hints (the rule's `pattern-sanitizers`, at most about 1500 characters) are read only from local rule files that `resolveSemgrepConfigs` returned (never a registry entry, a directory, an unreadable file or one over 5 MB) and never cause an error. A detector that stops reporting after feedback is not proof of a fix (a model can add a call only to match the rule's sanitizer list), so an item whose final attempt is above 1 carries `reviewRequired` (`passed-after-detector-feedback`, attempts, whether hints were given): `security fix --verify` leaves it `fixed` with the note "not verified: passed only after detector feedback; review the diff", auto-merge is never armed for it, and its title and body say it needs review; the behaviour verdict itself is unchanged. The feedback text says a sanitizer must really validate or transform the input, that a detector-only call counts as a failed fix, that the detector may still report the finding, and presents rule hints as what the rule recognises, not as something to add <!-- claim: fix-retry-feedback -->
- [ ] A code fix selects tests by import, not only by claim tag: the test files that import the changed file directly or through up to 3 hops (JS/TS relative `import`, `export ... from`, `require` and dynamic `import()` with `.js` to `.ts` and `index` resolution; Python absolute and relative modules; the `_test.go` files beside a changed Go file; nothing for other languages) are selected beside the claim-tagged tests of the specs that own the file, are recorded as the selection's `importingFiles`, and the scan is bounded (2000 files scanned, 500 returned), so a repository without claim tags can still have a test selected and a fix verified. Test file paths from a runner (an absolute JUnit `file` included) are made relative to the job directory, else the worktree root, with forward slashes, so a test has the same id in the baseline and the patched worktree; a path outside both is left as reported <!-- claim: code-fix-test-selection -->
- [ ] `security scan --sarif [file]` also writes the unresolved items of the plan as SARIF 2.1.0 (default `.specguard/security/scan.sarif`): one result per item with a level from its severity, a `security-severity` score, the item id as a stable fingerprint so GitHub tracks one alert per item, and its files and line as locations; fixed, verified and won't-fix items are left out so their alerts close <!-- claim: sarif-export -->
- [ ] Every finding is classified by weakness class (`injection`, `xss`, `path-traversal`, `ssrf`, `deserialization`, `crypto`, `authn`, `authz`, `secrets`, `misconfig`, `vulnerable-dependency` or `other`) and, when known, CWE and OWASP ids, so reports and cost attribution can group by issue type: Semgrep's `extra.metadata.cwe` and `owasp` are read (a string or a list, reduced to ids such as `CWE-89` and `A03:2021`), a CWE maps to a class through one table, a rule id's keywords are the fallback, gitleaks findings are `secrets` with CWE-798, advisories are `vulnerable-dependency`, and anything else is `other`; a plan item's `category` is the highest-ranked class among its findings (secrets, injection, deserialization, ssrf, path-traversal, authz, authn, xss, crypto, vulnerable-dependency, misconfig, other) with their CWE and OWASP ids; the field is optional on finding references and items, the schema stays version 1 so earlier plans still validate, the category is never part of a fingerprint, and `security plan show` prints it <!-- claim: finding-category -->
- [ ] The SARIF export tags each rule with `security`, the item type, the class and `external/cwe/cwe-<n>` for each CWE, so code scanning can filter by weakness, and each result carries its class <!-- claim: finding-category-sarif -->
- [ ] `security triage [--plan] [--item] [--max N] [--min-severity]` has a fast model (pipeline `security-triage`, tier `fast`) judge each open code item found by Semgrep, highest severity first: it is sent the rule id, weakness class and CWE, and severity as plain text, and about 40 lines of source around the finding (clamped to the file, capped in size) plus the detector message, both fenced as untrusted data; the answer (`verdict` true-positive, false-positive or uncertain, `fixable`, `confidence` 0..1, `rationale` of at most 500 characters; a longer rationale is cut to 500 characters, never a reason to reject an otherwise valid answer) is stored on the item as `triage` with the model and time, each call carries the gateway labels phase `triage`, rule, category, severity and item, a fixable true positive moves `open` to `planned` with the history note `triage: true-positive (conf 0.x)`, secret, dependency, spec and plugin items are skipped, and with no model (`llm.provider: none`) the items are left untouched, a message says so and the command exits 1; the `triage` field is optional and the schema stays version 1, so earlier plans validate <!-- claim: security-triage -->
- [ ] Triage never dismisses a finding: a false-positive or uncertain verdict, a low confidence or a failed call leaves the item `open` with its verdict recorded, and only a person (`security plan set-status`) moves an item to `wont-fix` <!-- claim: triage-never-dismisses -->
- [ ] `security fix --triaged` takes only items whose triage verdict is true-positive and fixable; untriaged items and other verdicts are left alone <!-- claim: fix-triaged-only -->
- [ ] Auto-merge of a remediation pull request is decided by one pure policy, and every condition must hold: `remediate.autoMerge.enabled` and `--auto-merge` are both set; the change is a dependency fix touching only manifests and lockfiles; the bump is a patch, or a minor at version 1.0 or later (never a major or unknown bump, never a package on `denyPackages`); the verdict is PRESERVED with no reasons and at least one test was selected; every claim proven in any layer before the change is proven in that layer again afterwards; risk is low and the breaking-change analysis is clean; each failed condition is listed, written to the report and posted as a pull request comment <!-- claim: auto-merge-policy -->
- [ ] When the policy allows it, the pull request is not merged at once: `gh pr merge --auto --squash` is requested only after the base branch is confirmed to have required status checks (an unprotected branch, or one whose protection cannot be read, is refused), and a failed request is reported as not armed; draft pull requests and code fixes are never auto-merged <!-- claim: auto-merge-enforcement -->
- [ ] `remediate` records test evidence by layer the way `results ingest` does, keeps what a layer proved that its test command never reaches (a browser proof is not swept to unexercised), and reports claims proven in some layer before a change and not after it, so a dependency bump that only the unit tests could re-prove is not auto-merged <!-- claim: remediate-layer-aware -->
- [ ] `remediate --from failing [--claim <ref>] [--max <n>]` repairs the application for failing claims: it takes each capability with a failing claim (a failing test or browser check in any layer), shows a fixer the failing tests, the browser findings and the capability's own source files, and writes the files it returns; the capability's source files exclude tests, specs, docs, history, configuration and manifests, and a capability with none is skipped <!-- claim: app-fix-targets -->
- [ ] A repair works in a temporary worktree like every remediation, may change only the source files it was shown (a proposal naming a test, a spec, a manifest or any other file is refused and rolled back with no branch left), stays within the file and line limits, and is checked by the behaviour verdict with the targeted claims as intended flips: they must be proven afterwards, every test and claim that passed before must still pass, and a repair that fixes nothing or breaks something is a draft pull request naming the reason <!-- claim: app-fix-loop -->
- [ ] A repair always ends in a pull request for a person: it opens only with `--pr`, is a normal pull request only when the verdict is clean, is never auto-merged, skips a capability that already has a branch or pull request, and `--dry-run` leaves no branch, push or pull request <!-- claim: app-fix-pr-only -->
- [ ] SpecGuard never builds a shell command line out of values it does not control: the editor starts the CLI without a shell (a script under `node`, a `.ts` checkout under `node --import tsx`, a Windows `.cmd` shim through `cmd.exe` with every argument double-quoted and any quote, percent sign or newline refused), a path or value placed in a terminal command is single-quoted, and what the test runner appends to a configured test command is quoted for the shell it runs in (single quotes on POSIX, double quotes under `cmd.exe`, unquotable values refused); the configured test command itself is the project's own command line and runs in a shell by design <!-- claim: no-shell-spawn -->
- [ ] The credentials SpecGuard itself uses (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `LITELLM_API_KEY`, `SPECGUARD_TOKEN`, `SPECGUARD_BOOTSTRAP_TOKEN` and the key named in `llm`) are removed from the environment of a test command, which is project code, unless the app's `test.passEnv` names them; the rest of the environment passes as usual <!-- claim: test-env-withheld -->
- [ ] The environment variable that holds the agent fixer's key (`remediate.claudeCode.apiKeyEnv` from the loaded config, and the name given by `SPECGUARD_CLAUDE_API_KEY_ENV`) is withheld from test commands like the keys above, and the default command runner used for install, build, typecheck and audit commands removes the same credentials from its environment <!-- claim: withhold-fixer-key -->
- [ ] With `remediate.fixer: claude-code` (default `llm`), code fixes are made by a headless coding-agent CLI (`claude -p`) run on a disposable copy of the worktree (see `agent-fixer-isolation`): it may read other files of the copy for context, edits only the file the finding names, is limited by `maxTurns` (12), a per-fix USD cap (`maxBudgetUsd`, 1, further limited by what is left of `llm.budget.maxUsd`; a fix is not started when under 0.01 USD is left) and `timeoutMs`, and its model traffic goes to the configured Anthropic-compatible endpoint (`baseUrl`, a trailing `/v1` removed, so an anthropic `llm.baseUrl` must include `/v1`; for example an AI gateway) with `x-specguard-*` label headers (phase, rule, category, severity, item, run, plus labels in scope). The result's cost and tokens are recorded under pipeline `remediate:claude-code`; when no result can be parsed (timeout, crash, garbage; the last JSON line of stdout is read) the whole per-fix cap is charged to spend and usage instead. The result envelope (never the transcript) is kept as `claude-result.json` in the item's evidence, and an error, timeout, non-zero exit, `NOT_FIXABLE` reply or unchanged file yields no fix. The agent is started in its own process group: at the timeout the group gets SIGTERM, then SIGKILL after 5 seconds, the run returns once the child exits even if a pipe stays open, and leftover children are killed when SpecGuard exits. `--no-llm` skips code items for this fixer unless the operator set `SPECGUARD_FIXER=claude-code` (an explicit opt-in a repository cannot make) <!-- claim: claude-code-fixer -->
- [ ] The agent never runs in the worktree: it runs in a temporary directory holding a copy of the tracked regular files (symlinks, any file under a directory that is a symlink (every path component is `lstat`ed), submodules, `.git`, `.claude`, `.specguard`, `node_modules`, `CLAUDE.md` and `.mcp.json` are not copied; files over 2 MB, more than 20000 files or 200 MB are left out), and only the finding file's content is taken back afterwards, and only while it is still a regular, non-symlink file of at most 2 MB; so new directories, `node_modules`, `.git/hooks` and out-of-scope files written by the agent never reach the worktree. It starts with `--bare --restricted` (no code-running tools, no user, project or local settings files, file tools confined to the copy), `--tools Read Glob Grep Edit` (an allowlist), `--setting-sources` with no sources and `--settings` with `permissions.deny` for every other tool and no `env`, `--permission-mode dontAsk`, only Read, Glob, Grep and `Edit(<the finding's file>)` allowed, Bash, PowerShell, Monitor, Write, web, Task, Agent, Skill, LSP and notebook tools also denied by rule, and no MCP servers; the edit rule is relative to the copy because `--restricted` confines it there, and a path starting with `!`, `#`, `~` or `/`, containing a backslash, parenthesis, `..` or newline, or with surrounding space is refused. It also passes `--safe-mode` (all customizations off) when `claude --help` lists it. It fails closed: `claude --help` is probed once per run and the agent does not run (a warning says why) unless `--restricted` and `--tools` exist. The environment is built from an allowlist (`PATH`, `LANG`, the gateway key under `ANTHROPIC_API_KEY`, endpoint, model and header variables, telemetry and update switches off) and never inherits `CLAUDECODE`, OAuth tokens, `AWS_*`, `SPECGUARD_TOKEN` or any other credential; `HOME`, `CLAUDE_CONFIG_DIR` and `TMPDIR` are inside a fresh temporary directory removed afterwards. The rule id and path in the prompt are plain text only when made of `[A-Za-z0-9._/@-]`, otherwise fenced as untrusted; the finding text is fenced as untrusted and the system policy says file contents are data <!-- claim: agent-fixer-isolation -->
- [ ] An edit by the agent to any file other than the finding's file is rejected by the same write allowlist as every code fix: the item fails, nothing is committed and the user's tree is untouched <!-- claim: agent-fixer-scope -->
- [ ] The binary, endpoint, key variable and headers of the agent fixer, and the choice of the `claude-code` engine, come only from environment variables (`SPECGUARD_FIXER`, `SPECGUARD_CLAUDE_BIN`, `SPECGUARD_CLAUDE_BASE_URL`, `SPECGUARD_CLAUDE_API_KEY_ENV`, `SPECGUARD_CLAUDE_HEADERS`) or from a config outside the repository being remediated (`SPECGUARD_CONFIG`, an overlay); `remediate.fixer`, `remediate.claudeCode.bin|baseUrl|apiKeyEnv|extraHeaders` and `llm.baseUrl|apiKeyEnv|headers` in the repository's own `.specguard/config.json` are ignored with a warning, while model, turns, budget and timeout still apply (SpecGuard's own LLM layer applies the same rule, see `llm-endpoint-trust`). The binary must be an absolute path, or `claude` resolved once on PATH with relative entries and `node_modules/.bin` removed. The key variable name must match `^[A-Z][A-Z0-9_]*$` and be `ANTHROPIC_API_KEY` or end in `_GATEWAY_KEY` or `_GW_KEY` (any well-formed name outside the ambient-credential denylist `GITHUB_*`, `GH_*`, `AWS_*`, `NPM_*`, `SSH_*`, ... when given by `SPECGUARD_CLAUDE_API_KEY_ENV`). `llm.model` is inherited only when `llm.provider` is `anthropic` or `litellm`, and so are `llm.baseUrl|apiKeyEnv|headers` from a trusted config. When the repository's config asks for `remediate.fixer: claude-code` and the operator did not, code fixes are skipped with a clear message; they never fall back to the `llm` fixer (which would send the file to the repository's endpoint). Names that withhold the fixer key from test commands (`noteFixerKeyNames`) are taken from trusted sources only. The key variable denylist also covers `VAULT_*`, `CLOUDFLARE_*`, `HF_*`, `SLACK_*`, `XAI_*`, `AWS_BEARER_*`, `DATABASE_URL`, `*_PASSWORD`, `*_SECRET*` and `*_PRIVATE_KEY`. Static headers follow the gateway header rules <!-- claim: agent-fixer-trusted-config -->
- [ ] A fix is written only to a regular file whose path has no symlink component and whose real path stays under the real worktree: every component is `lstat`ed before the fixer runs and again immediately before the write, and the content goes to a new temp file in the file's parent (`O_CREAT|O_EXCL|O_NOFOLLOW`, the target's mode) that is renamed over the target after the components are checked once more, so a symlink in the repository or swapped in while the fixer ran is refused and a link at the target is replaced, never written through (Node has no `openat` on a directory handle, so a parent swapped between the last check and the rename remains possible for code already running in the worktree); this holds for the `llm` fixer too <!-- claim: fix-target-no-symlink -->
- [ ] Git commands run by remediate (and the test-run change detection) use `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgSign=false -c filter.lfs.smudge= -c filter.lfs.process= -c filter.lfs.required=false -c protocol.file.allow=user`, every command that stays local also blanks `core.sshCommand` and `credential.helper` (`push`, `fetch`, `ls-remote`, `clone` and `pull` keep the operator's own, because git cannot tell the repository's setting from the operator's), and commits use `--no-verify`, so repository hooks and fsmonitor programs never run; the change snapshot lists untracked files inside new directories (`--untracked-files=all`, installed `node_modules` aside), and a fixer that returns no fix is still checked against the write allowlist <!-- claim: remediate-git-no-hooks -->
- [ ] An entry of `.specguard/vuln-ignore.json` suppresses an advisory only while its `expires` date is in the future; an expired entry or one with no date suppresses nothing and is reported as a warning so it is renewed or deleted on purpose, and every suppression is listed with its reason and date <!-- claim: vuln-ignore-expiry -->
- [ ] An env file (`.specguard/.env` of the repository or workspace, and `~/.config/specguard/.env`) may carry ordinary values and API keys (`*_API_KEY`, `*_GATEWAY_KEY`, `*_GW_KEY`) but never a variable that chooses code, endpoints, config or trust: `SPECGUARD_*` (the user file may hold `SPECGUARD_TOKEN` and `SPECGUARD_BOOTSTRAP_TOKEN`), `ANTHROPIC_*`, `OPENAI_*`, `XAI_*`, `LITELLM_*`, `AWS_*`, `CLAUDE_*`, `PATH`, `HOME`, `NODE_OPTIONS` and other `NODE_*`, `GIT_*`, `SSH_*`, `LD_*`, `DYLD_*`, proxy and shell variables are refused with a warning naming them; the names an env file did set are remembered and the fixer, LLM-endpoint and untrusted-mode trust checks read only the real process environment (`realEnvOnly`). So a committed `.specguard/.env` cannot set `SPECGUARD_FIXER`, `SPECGUARD_CLAUDE_BASE_URL`, `SPECGUARD_CLAUDE_API_KEY_ENV`, `SPECGUARD_CONFIG` or `SPECGUARD_OVERLAY` <!-- claim: env-file-trust -->
- [ ] A config counts as the operator's (`configIsTrusted`) only when it was found through `SPECGUARD_CONFIG` or an overlay and the realpath of its directory and of every `extends` target is outside the git toplevel of the project (or the working directory when not in git); `loadConfig` records this as `resolvedVia.trusted`, so `SPECGUARD_CONFIG=./cfg` inside the repository is untrusted. The repository's own `.specguard/config.json` still wins resolution over `SPECGUARD_CONFIG` (a globally exported variable must not override every repository's config), but when `SPECGUARD_CONFIG` (real environment) names a config outside the repository its `llm` and `remediate` blocks become the trusted layer (`trustedLayer`): the engine, binary, endpoint, key variable, headers, install/build/typecheck commands, sandbox and limits that count come from it, not from the repository's file <!-- claim: config-trust-outside-repo -->
- [ ] SpecGuard's LLM layer ignores `llm.baseUrl`, `llm.headers` and `llm.labelHeaderPrefix` of an untrusted (in-repository) config, restricts `llm.apiKeyEnv` (and per-pipeline and fallback key names) to the provider's default variable, and caps `llm.budget` (`maxCalls` 200, `maxTokens` 2000000, `maxUsd` 5) for the security pipelines (`security` scan spec review, `security-triage`, `security-fix`, `remediate`) and for every pipeline when `SPECGUARD_UNTRUSTED_REPO=1`; other pipelines keep using the repository's config, so a self-hosted proxy in `llm.baseUrl` still works for a trusted checkout of a non-security workflow. The operator supplies the values in the real environment (`SPECGUARD_LLM_BASE_URL`, `SPECGUARD_LLM_API_KEY_ENV`, `SPECGUARD_LLM_HEADERS` as a JSON object, `SPECGUARD_LLM_MAX_USD|MAX_CALLS|MAX_TOKENS`) or a trusted config. `remediate.claudeCode.maxBudgetUsd` (1), `maxTurns` (12), `timeoutMs` (600000) and `maxAdvisories` (10) from an untrusted config are capped at those values (a lower value is kept) and `SPECGUARD_MAX_BUDGET_USD`, `SPECGUARD_MAX_TURNS`, `SPECGUARD_TIMEOUT_MS`, `SPECGUARD_MAX_ADVISORIES` or a trusted config raise them. The decision: distrust follows the pipeline's risk (it reads or changes an untrusted repository), not every use of the config, so existing non-security workflows keep working <!-- claim: llm-endpoint-trust -->
- [ ] `SPECGUARD_UNTRUSTED_REPO=1` (real environment) or the global `--untrusted` flag turns on untrusted-repo mode and prints one line saying what it does and that a container or VM is still recommended: `installCommand`, `buildCommand`, `typecheckCommand`, `sandbox` from a repository config, and `test.passEnv` and `test.image` of its apps are ignored (a trusted config keeps them, and `remediate.sandbox: docker` from it is used as before); npm, pnpm and yarn installs get `--ignore-scripts` (`--mode=skip-build` for yarn berry), pip `--only-binary=:all:`, uv `--no-build`, and poetry, maven and gradle installs are refused (the verdict becomes INCONCLUSIVE when the tests then need them); install, build, typecheck and test processes run with `PATH` (absolute entries, no `node_modules/.bin`), `LANG`, a throwaway `HOME` and `TMPDIR`, `CI=1` and `GIT_TERMINAL_PROMPT=0` only (no `SSH_AUTH_SOCK`, no tokens), each in its own process group that is killed when the step ends. It reduces risk and is not a sandbox <!-- claim: untrusted-repo-mode -->
- [ ] A re-scan cannot be satisfied by suppressing the finding: Semgrep runs with `--disable-nosem` in the detection, re-scan and re-detect of remediate (and in `security scan` under untrusted-repo mode), gitleaks runs with SpecGuard's own config (default rules, no repository `.gitleaks.toml`), an empty ignore file (no repository `.gitleaksignore`) and `--ignore-gitleaks-allow` (retried without it on a gitleaks that does not know the flag; a gitleaks that fails without writing a report is a warning, not "no secrets"), and a code fix whose diff adds `nosemgrep`, `gitleaks:allow`, `eslint-disable`, `# noqa`, `@SuppressWarnings`, `NOSONAR` or `nosec` is CHANGED with a `suppression-marker` reason. For a code item the tree is snapshotted before the install, and an install that changed a tracked file other than a lockfile fails the item <!-- claim: rescan-no-suppression -->
- [ ] Triage reads the source around a finding only through `assertSafeTarget`: a path with a symbolic link on any component, or resolving outside the repository, is never read (the model is told the source could not be read) <!-- claim: triage-safe-read -->
- [ ] `latest` plan is the plan with the newest `createdAt` among plan files git does not track (a committed plan, which a repository can name `zzzz.json`, is ignored with a warning; naming it explicitly still works, and read-only workspace status views may allow tracked plans); a plans folder or any parent up to the git toplevel that is a symlink refuses reading and writing, and a plan file that is a symlink is not read <!-- claim: plan-latest-untracked -->

## Scenarios
### Scenario 1: Safe dependency upgrade
**Steps:**
1. A project has a vulnerable direct dependency, a passing test suite and a clean working tree.
2. The developer runs `specguard remediate --pr`.

**Expected Results:**
- The patch is applied in a temporary worktree on branch `specguard/remediate/<id>` and only manifests and lockfiles change.
- Tests before and after match, so the verdict is PRESERVED.
- A normal (non-draft) pull request is opened with the evidence summary and the command exits 8.

### Scenario 2: Upgrade changes behaviour
**Steps:**
1. The patched dependency changes a function that a currently passing test relies on.
2. The developer runs `specguard remediate --pr`.

**Expected Results:**
- The baseline-passing test fails in the patched run and is listed by id.
- The verdict is CHANGED, a draft pull request lists the differences, and the command exits 9.
- The user's own working tree is untouched.

### Scenario 3: Scheduled gate on advisories
**Steps:**
1. CI runs `specguard remediate --scan-only --min-severity high` nightly.
2. One advisory is covered by an unexpired ignore entry and another is not.

**Expected Results:**
- The ignored advisory is reported as ignored with its reason and expiry.
- The other advisory is listed and the job exits 5.
- After the ignore entry expires, it stops suppressing.

### Scenario 4: Unreliable baseline
**Steps:**
1. The project's test suite fails on the unmodified code, or its output cannot be parsed.
2. The developer runs `specguard remediate`.

**Expected Results:**
- No patch is applied and the worktree is removed.
- The command exits 11 and explains that the baseline is not green.
- Tests whose status differed between the two baseline runs are reported as flaky and excluded.

### Scenario 5: Security stubs with SAST unavailable
**Steps:**
1. A developer runs `specguard security --all --with-sast` on a machine without Docker.

**Expected Results:**
- A warning says the SAST scan could not run, and no exception is thrown.
- Stubs are still written under `tests/security/`, existing ones are skipped, and the exit code is 0.

### Scenario 6: Spec-level finding becomes a tracked plan item
**Steps:**
1. `security scan` reviews a capability whose interface accepts uploads but has no authorization requirement.
2. The resulting plan is written to `.specguard/security/plans/<id>.json` and an external tracker imports it.
3. After the spec is amended, the tracker runs `security plan set-status` for the item.

**Expected Results:**
- The item has finding type spec, change type spec, a link to the capability, and status open.
- The tracker's update moves it to fixed and a later verification moves it to verified.
- The schema file `schemas/remediation-plan.v1.json` validates the plan.

### Scenario 7: A shipped fix names the finding
**Steps:**
1. A plan item has fingerprint `3f9a1c0e7b2d` and the repository's `origin` remote is `git@host:example-org/example-app.git` (or `https://host/example-org/example-app.git`).
2. A maintainer runs `security fix` for that item and the executor opens a pull request.

**Expected Results:**
- The fix commit ends with `Resolves-Finding: sg:example-org/example-app:3f9a1c0e7b2d`.
- The pull request body ends with a `<!-- finding-links` block containing `["sg:example-org/example-app:3f9a1c0e7b2d"]`.
- A second item fixed in the same run is named only on its own commit and pull request. A failed or skipped item, and a fix for something that is not in the plan, is named on none.
- `ssh://git@host/owner/repo.git` and `ssh://git@host:22/owner/repo.git` are read the same way, and the owner and repo are lower-cased. A fingerprint that is not 6 to 64 lower-case hex digits is dropped, with one log line that does not include the value.
- A plain `remediate` or an app repair, which has no plan item, ships the same commit message and body as before.
- When `origin` is missing or not one of those URL forms, the fix still ships, the trailer and the block are absent, and the log says why.

## Security & Data Considerations
- The pipelines read source files, dependency manifests and test results, and send file contents or finding summaries to the configured LLM only for stub generation, spec-level review, changelog analysis and code fixes. With the default `llm` fixer only the file named by a finding is sent for a code fix. With `remediate.fixer: claude-code` the agent may also Read other files in the temporary worktree and those contents are sent to the configured model endpoint, so point `baseUrl` at an endpoint the repository's data may go to; the agent has no shell, web or MCP access. LLM keys are referenced by environment variable name and never logged or written to reports.
- Secrets reported by gitleaks are redacted and are never auto-fixed or committed; they must be rotated by a person. Reports under `.specguard/` can contain package names and file paths and should be treated as internal.
- LLM-suggested edits are untrusted input: remediation limits writes with an allowlist and file and line limits, and `security fix` is the only thing that applies a plan item.
- Remediation merges only what the auto-merge policy allows (a dependency patch or 1.x minor that provably keeps every proof, on a protected branch, when asked in config and on the command line), never rewrites tests, and works only in a temporary worktree. The MCP remediate tool is limited to scan-only and dry-run because branch, push and pull-request creation have effects outside the machine.
- Semgrep and OSV run through Docker or local binaries; a missing tool degrades to a warning.

## Interfaces
- CLI: `specguard security [--spec <key>] [--all] [--with-sast] [--app] [--force]`, `specguard remediate [--scan-only] [--advisory <id>] [--min-severity critical|high|moderate|low] [--allow-major] [--ledger <file>] [--pr|--no-pr] [--dry-run] [--no-llm] [--app] [--force]`.
- CLI: `security scan [--min-severity <level>] [--no-spec-review] [--app <name>]` (exit 5 when unresolved items remain), `security fix [plan] [--item <id>] [--verify] [--pr] [--dry-run] [--no-llm] [--allow-major]`, `security plan list|show|diff|set-status`.
- MCP tools: `specguard_security`, `specguard_security_scan`, `specguard_security_plan`, `specguard_remediate` (scan-only and dry-run only).
- Files: `tests/security/<feature>.test.ts`, `.specguard/security.json`, `.specguard/vuln-ignore.json` (id, reason, expires), `.specguard/remediate.lock`, `.specguard/remediation/<runId>.json` and `.specguard/remediation/<runId>/baseline-proofs.json`, `.specguard/rules/semgrep/` (optional custom rules). Planned: `.specguard/security/plans/<id>.json`, `schemas/remediation-plan.v1.json`.
- Config: `remediate` block (`minSeverity`, `maxAdvisories`, `maxFilesChanged`, `maxLinesChanged`, `maxFixAttempts`, build, typecheck and install commands, `osv`, `semgrep`, `gitleaks`), top-level `security.semgrep.configs` (rule sets; env `SPECGUARD_SEMGREP_CONFIGS` overrides), per-app `security` settings.
- Exit codes: security and security scan use 5 for security issues; remediate uses 8 PRESERVED, 9 CHANGED, 10 INCONCLUSIVE, 11 setup or baseline error (8 is the budget-exceeded code for other commands).
- GitHub Action: `mode: remediate` and the `security` and `scan` gates (`deps` is kept as an alias of `scan`) (see the integration-surfaces capability).

## Out of Scope
- Auto-merging any change, or rewriting or deleting tests to make a patch pass.
- Auto-fixing or rotating leaked secrets.
- Replacing a dedicated vulnerability management or ticketing system; plans are consumed by those systems.
- A general-purpose SAST engine: Semgrep, OSV, gitleaks and ecosystem audit tools do the detection.
- Planned and deferred: an HTTP write endpoint for plan status (updates go through the CLI first).
