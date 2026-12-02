---
id: gate-publish-anywhere
kind: capability
title: A gate run outside hosted CI publishes its plan and proof
parent: system
value: The proof gate and publish work wherever the gates actually ran (a laptop, a cloud agent, a command node), and anyone allowed to read a project can fetch the newest remediation plan and SARIF file for any branch from the team server without being able to change it.
status: draft
sources:
  - "src/core/runner.ts"
  - "src/pipelines/ci-run.ts"
  - "src/server/central/branch-routes.ts"
tests:
  - "tests/core/runner.test.ts"
  - "tests/pipelines/publish-anywhere.test.ts"
  - "tests/pipelines/ci-run-local.test.ts"
  - "tests/server/branch-routes.test.ts"
  - "tests/server/branch-backend-contract.test.ts"
docs:
  - "docs/team-server.md"
history:
  - 2026-12-01-brief-for-request-6-sg-2-run-the-gate-an
  - 2026-12-02-brief-for-request-50-a-local-specguard-c
  - 2026-12-02-local-gate-run-without-a-base-fails-closed
---

# A gate run outside hosted CI publishes its plan and proof

## Problem & Value
SpecGuard's gate (`specguard ci run`) and its publish step (`specguard publish --push`) were built for GitHub Actions. They read the commit, branch and origin from Actions variables, and with no Actions environment they know little about the run. The team server then shows a project from its newest snapshot on the default branch, so a branch's plan is not available to anyone else. This shop does not use hosted CI. Proof comes from the product repository's own gates, run on a developer's laptop, in the coding agent that made the change, or on a command node. Consumers such as Defense Command (plan 13 I3) need the newest remediation plan and SARIF file for a given project and branch, and must be able to read them without the power to change them.

This capability makes the gate and publish work from any of those places, records honestly which kind of runner produced a run, and gives read-only callers two branch-aware routes on the team server. It leaves alone which origins count as certified (`src/core/proof-statement.ts`) and the auto-merge policy.

A gate that runs where no base can be found must say so and stop. Today a local run whose merge base with the default branch cannot be resolved (a single-branch or shallow clone on a command node, with no origin/HEAD, main or master) and that was not given `--base` quietly skips the comparison: it builds no packet, runs every claim's tests, writes a proof note for the commit to the local notes ref, and exits 0. Nothing in that outcome says the change was never judged. The gate is fail-open exactly where the shop's command node is most likely to run it. The run must instead fail closed: log why, name `--base` as the remedy, exit non-zero, and write no note.

## Users & Journeys
- A developer runs `specguard ci run --dry-run` and `specguard publish --push` on a laptop after `npm test`, and the team server then holds that branch's plan and proof.
- A coding agent that made a change runs the same two commands in its own environment and publishes under the project's token.
- A command node runs the gates on a schedule and publishes every branch it checks. When its clone has no reachable default branch, the run tells the operator to pass `--base <ref>` and exits non-zero, so the scheduler sees a failure and no proof note claims the commit was gated.
- Defense Command, holding a viewer token, fetches `GET /api/v1/projects/:project/security/sarif?branch=<b>` and gets the newest SARIF file for that branch, and is refused if it tries to publish.

## Requirements
- [ ] With no GitHub Actions environment, `specguard ci run` takes the commit under test from git `HEAD` and the base from `--base <ref>`, else the merge base with the configured default branch (the change config's `baseRef`, then origin/HEAD, origin/main, main, master). When a base resolves, it writes the proof packet to the artifact directory and the proof note to the local notes ref, makes no request to GitHub, and exits with the packet's gate verdict (0 pass, 13 for a blocked enforce capability), exactly as it does under Actions for the same tree. A local run never judges without a base: it either compares the change with a resolved base or fails as the next requirement says. <!-- claim: ci-run-off-actions -->
- [ ] With no GitHub Actions environment and no base (no `--base`, and no default-branch candidate resolves to a merge base), `specguard ci run` fails closed: it logs the resolver's error naming the refs it tried, logs that `--base <ref>` is the remedy, sets exit code 1 (`ExitCode.InternalError`, the same code the `--base` failure path uses), runs no tests, writes no proof packet, and writes no proof note for the commit under the local notes ref. This holds with and without `--dry-run`. A `--base` that is given but does not resolve keeps today's behaviour: the same exit code and a message naming the ref. <!-- claim: ci-run-no-base-fails-closed -->
- [ ] With no GitHub Actions environment, `specguard publish` tags the snapshot with the commit from git `HEAD` and the branch from `--branch`, else the checked-out branch. `--push` with a detached `HEAD` and no `--branch` is refused with a message naming `--branch`, and the local snapshot file is still written. <!-- claim: publish-off-actions-provenance -->
- [ ] Every snapshot records a `runner` object: `kind` (`github-actions`, `laptop`, `cloud-agent` or `command-node`) and an optional host label. `kind` comes from `--runner` or `SPECGUARD_RUNNER`, else `github-actions` when `GITHUB_ACTIONS=true`, else `laptop`. An unknown value is refused before anything is written. The field is optional on the wire, so a server or client without it keeps working, and a stored snapshot without it reads as `kind: unknown`. <!-- claim: runner-kind-recorded -->
- [ ] Recording a runner kind never changes a snapshot's `origin` or any certification level. The same tree published with each runner kind yields the same proof-statement levels it yields today. <!-- claim: runner-does-not-certify -->
- [ ] Both backends (files and Postgres) can return a project's newest snapshot for a named branch, held to the same contract test. "Newest" means the snapshot received last by the server. Two publishes to the same branch return the second, a publish to another branch does not change the answer, and an unknown branch or project returns nothing. <!-- claim: newest-per-branch-storage -->
- [ ] `GET /api/v1/projects/:project/security/plans/latest?branch=<b>` returns the remediation plan held in that branch's newest snapshot, together with the snapshot's branch, commit, runner kind, origin, received time and who published it. Without `branch` the route behaves exactly as today (default branch, merged plan). A branch with no snapshot answers 404 naming the branch. <!-- claim: branch-plan-route -->
- [ ] `GET /api/v1/projects/:project/security/sarif?branch=<b>` returns that same plan's unresolved items as SARIF 2.1.0 with content type `application/sarif+json`. The output comes from the same `planToSarif` the CLI's `security scan --sarif` uses, so for one plan the server's SARIF and the CLI's file are byte-identical. Without `branch` it serves the default branch. It answers 404 when no plan exists. <!-- claim: branch-sarif-route -->
- [ ] A caller holding a viewer token, or a viewer browser session, can read both branch routes for a project it may read and nothing outside that project. Its attempt to publish a snapshot answers 403, stores nothing, leaves the newest snapshot for every branch unchanged, and is recorded in the audit trail as a refused write with the reason. `specguard publish --push` with that token exits non-zero, prints the refusal, and still writes the local snapshot file. <!-- claim: read-only-caller-refused -->
- [ ] A snapshot published with `--push` from an environment with neither `GITHUB_ACTIONS` nor `CI` set, using the project's token, can be read back through the branch routes. The plan equals the one in the local snapshot file, and the SARIF equals `planToSarif` of that plan. This holds on the file backend and on the Postgres backend. <!-- claim: publish-then-read-back -->
- [ ] Neither branch route returns source code, evidence blobs or credential values. Responses pass through the API's existing redaction, and the routes are rate-limited and audited like the other project reads. <!-- claim: branch-routes-safe -->

## Scenarios
### Scenario 1: A laptop publishes, Defense Command reads
**Steps:**
1. On branch `feat/x`, a developer runs `npm test`, `specguard security scan`, then `specguard publish --push` with the project token and no CI variables set.
2. A viewer token calls `GET /api/v1/projects/specguard/security/sarif?branch=feat/x`.

**Expected Results:**
- The response is SARIF 2.1.0 matching the developer's local plan, and the metadata route shows `runner.kind: laptop` and the developer's commit.

### Scenario 2: Two publishes on one branch, one on another
**Steps:**
1. Publish to `feat/x` (plan A), then to `feat/y` (plan B), then to `feat/x` again (plan C).
2. Read the newest plan for `feat/x` and for `feat/y`.

**Expected Results:**
- `feat/x` returns plan C and `feat/y` returns plan B.

### Scenario 3: A read-only caller tries to write
**Steps:**
1. With a viewer token, `POST /api/v1/projects/specguard/snapshots`.

**Expected Results:**
- 403, nothing stored, and a refused-write entry in the audit trail.

### Scenario 4: A command node's single-branch clone has no base
**Steps:**
1. Clone a project with `--single-branch --branch feat` so the clone has no origin/HEAD, no `main` and no `master`, and no `change.baseRef` in its config.
2. With no Actions variables, run `specguard ci run` without `--base`, then again with `--dry-run`.
3. Run `specguard ci run --base <sha of the real base>`.

**Expected Results:**
- Steps 2: exit code 1 both times, a log line listing the refs the resolver tried, a log line naming `--base <ref>`, no `packet.json`, and nothing under `refs/notes/specguard` for `HEAD`.
- Step 3: the run judges the change against the given base and exits with the packet's verdict, as before.

## Security & Data Considerations
Only what `publish` already sends leaves the machine: specs, history, trace, proof rows, plans and contracts. The new `runner` field adds a kind and an optional host label, never credentials or environment dumps. SARIF reveals where vulnerabilities sit (file and line), which the existing findings route already shows to viewers. The new routes inherit project scoping, redaction, rate limits and audit. `runner.kind` is self-declared by whoever publishes, so this package does not use it to grant trust. Certification is unchanged until a person decides how a command node proves its identity. Failing closed on a missing base removes a way for an unjudged commit to acquire a local proof note; the failure log carries ref names only.

## Interfaces
- CLI: `specguard ci run [--base <ref>]`, `specguard publish [--push] [--branch <name>] [--runner <kind>]`, env `SPECGUARD_RUNNER`.
- API: `GET /api/v1/projects/:project/security/plans/latest?branch=<b>`, `GET /api/v1/projects/:project/security/sarif?branch=<b>`.
- Backend: `snapshots.latestOnBranch(project, branch)`.
- Snapshot: optional `runner: { kind, host? }`.

## Out of Scope
- Fetching the default branch from the remote, or deepening a shallow clone, so that a base appears on its own. The operator passes `--base`; auto-fetch may come later.
- A `specguard ci doctor` line that warns before the run that no base resolves. Useful, but not part of this fix.
- A new exit code distinct from `ExitCode.InternalError` for "could not judge". The existing code already means "the run could not do its job".
- Changing the integration-surfaces claim `ci-run-degrades`, which still holds: a missing base is the one error that fails the run.
- Whether a run on a command node (or any non-Actions runner) counts as certified. A person decides this, and Defense Command plan 13 I3 waits on that decision.
- Proving a runner's identity (signed attestations, per-node keys). It comes after the certification decision.
- The auto-merge policy (SG-3 and SG-4).
- Per-branch status edits: `PATCH` on plan items stays default-branch only, and a branch read returns the plan as published.
- Per-branch evidence runs and test reports, branch listing routes, and branch retention or garbage collection.
- Posting SARIF to GitHub code scanning or any other external store.
- MCP tools for the branch routes (the remote MCP may add them once the routes are stable).
