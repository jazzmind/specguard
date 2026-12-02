---
id: gate-publish-anywhere
kind: capability
title: A gate run outside hosted CI publishes its plan and proof
parent: system
value: The proof gate and publish work wherever the gates actually ran (a laptop, a cloud agent, a command node), and anyone allowed to read a project can fetch the newest remediation plan and SARIF file for any branch from the team server without being able to change it, where "newest" and "default branch" mean what the server saw, never what a client clock says.
status: draft
sources:
  - "src/core/runner.ts"
  - "src/server/central/branch-routes.ts"
  - "src/server/central/registry.ts"
  - "src/server/central/backend.ts"
  - "src/server/central/file-backend.ts"
  - "src/server/central/pg-backend.ts"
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
  - 2026-12-02-brief-for-request-51-newest-per-branch-is-the-servers-arrival-order
  - 2026-12-02-brief-for-request-51-unbranched-plan-and
---

# A gate run outside hosted CI publishes its plan and proof

## Problem & Value
SpecGuard's gate (`specguard ci run`) and its publish step (`specguard publish --push`) were built for GitHub Actions. This shop does not use hosted CI: proof comes from the product repository's own gates, run on a developer's laptop, in the coding agent that made the change, or on a command node. Consumers such as Defense Command (contract C1) read the newest remediation plan and SARIF file for a project and branch from the team server, read-only.

Two defects make that read untrustworthy. First, `centralRegistry.publish` merges the plan of every published snapshot into the project's single plan store whatever its branch, so a maintainer publish from `feat/x` changes what `GET /security/sarif` and `GET /security/plans/latest` return without `branch`, although the spec says those serve the default branch. Second, the Postgres `put` reads the newest `received_at` and inserts with no serialisation, so two concurrent publishes can share a stamp; the tie then falls to the snapshot id, which begins with the client's `createdAt`. A legacy snapshot with no `receivedAt` is also ranked by client `createdAt`, so a client clock ahead of the server outranks newer publishes until real time catches up.

This capability makes the gate and publish work from any runner, records which kind of runner produced a run, gives read-only callers two branch-aware routes, keeps the project plan store a default-branch store, and makes arrival order a server decision on both backends. It leaves alone which origins count as certified and the auto-merge policy.

## Users & Journeys
- A developer runs `specguard ci run --dry-run` and `specguard publish --push` on a laptop after `npm test`, and the team server then holds that branch's plan and proof.
- A coding agent that made a change runs the same two commands in its own environment and publishes under the project's token.
- A command node runs the gates on a schedule and publishes every branch it checks; its feature-branch publishes never change what the unbranched routes return.
- Defense Command, holding a viewer token, omits `?branch=` and gets the default branch's plan, or names a branch and gets the snapshot the server received last for it.

## Requirements
- [ ] With no GitHub Actions environment, `specguard ci run` takes the commit under test from git `HEAD` and the base from `--base <ref>`, else the merge base with the configured default branch. It writes the proof packet to the artifact directory and the proof note to the local notes ref, makes no request to GitHub, and exits with the packet's gate verdict (0 pass, 13 for a blocked enforce capability), exactly as it does under Actions for the same tree. <!-- claim: ci-run-off-actions -->
- [ ] With no GitHub Actions environment, `specguard publish` tags the snapshot with the commit from git `HEAD` and the branch from `--branch`, else the checked-out branch. `--push` with a detached `HEAD` and no `--branch` is refused with a message naming `--branch`, and the local snapshot file is still written. <!-- claim: publish-off-actions-provenance -->
- [ ] Every snapshot records a `runner` object: `kind` (`github-actions`, `laptop`, `cloud-agent` or `command-node`) and an optional host label. `kind` comes from `--runner` or `SPECGUARD_RUNNER`, else `github-actions` when `GITHUB_ACTIONS=true`, else `laptop`. An unknown value is refused before anything is written. The field is optional on the wire, so a server or client without it keeps working, and a stored snapshot without it reads as `kind: unknown`. <!-- claim: runner-kind-recorded -->
- [ ] Recording a runner kind never changes a snapshot's `origin` or any certification level. The same tree published with each runner kind yields the same proof-statement levels it yields today. <!-- claim: runner-does-not-certify -->
- [ ] Both backends (files and Postgres) can return a project's newest snapshot for a named branch, held to the same contract test. "Newest" means the snapshot the server stamped as received last; the stamp is the server's own clock and is never taken from the client. Two publishes to the same branch return the second, a publish to another branch does not change the answer, and an unknown branch or project returns nothing. <!-- claim: newest-per-branch-storage -->
- [ ] On both backends, stamping `receivedAt` and inserting the snapshot happen in one serialised step per project, so concurrent puts to one project (`Promise.all` of several `put` calls, including on pg-mem Postgres) receive strictly increasing `receivedAt` values with no two equal, and the put that resolves last is the one `latestOnBranch` returns for its branch. <!-- claim: concurrent-puts-stamped-in-order -->
- [ ] A stored record with no `receivedAt` ranks below every record that has one, whatever its client `createdAt`. A legacy record whose `createdAt` lies in the future never outranks a newer stamped record on the same branch, on either backend. <!-- claim: unstamped-ranks-last -->
- [ ] The registry merges a published snapshot's plan into the project plan store only when the snapshot's branch is a default branch (`main` or `master`) or the snapshot names no branch. A publish from any other branch is still stored, readable through the branch routes and counted by prune, but leaves the project plan store byte-for-byte unchanged, so `PATCH` on plan items keeps working on the default-branch store alone. <!-- claim: default-branch-plan-store -->
- [ ] `GET /api/v1/projects/:project/security/plans/latest?branch=<b>` returns the remediation plan held in that branch's newest snapshot, together with the snapshot's branch, commit, runner kind, origin, received time and who published it. Without `branch` it returns the project plan store, which holds only default-branch publishes: after publishing `main` and then `feat/x` last, the unbranched read still returns main's plan while `?branch=feat/x` returns the feature plan. A branch with no snapshot answers 404 naming the branch. <!-- claim: branch-plan-route -->
- [ ] `GET /api/v1/projects/:project/security/sarif?branch=<b>` returns that same plan's unresolved items as SARIF 2.1.0 with content type `application/sarif+json`. The output comes from the same `planToSarif` the CLI's `security scan --sarif` uses, so for one plan the server's SARIF and the CLI's file are byte-identical. Without `branch` it serves the default branch's plan from the project plan store, unchanged by a later feature-branch publish. It answers 404 when no plan exists. <!-- claim: branch-sarif-route -->
- [ ] A caller holding a viewer token, or a viewer browser session, can read both branch routes for a project it may read and nothing outside that project. Its attempt to publish a snapshot answers 403, stores nothing, leaves the newest snapshot for every branch unchanged, and is recorded in the audit trail as a refused write with the reason. `specguard publish --push` with that token exits non-zero, prints the refusal, and still writes the local snapshot file. <!-- claim: read-only-caller-refused -->
- [ ] A snapshot published with `--push` from an environment with neither `GITHUB_ACTIONS` nor `CI` set, using the project's token, can be read back through the branch routes. The plan equals the one in the local snapshot file, and the SARIF equals `planToSarif` of that plan. This holds on the file backend and on the Postgres backend. <!-- claim: publish-then-read-back -->
- [ ] Neither branch route returns source code, evidence blobs or credential values. Responses pass through the API's existing redaction, and the routes are rate-limited and audited like the other project reads. <!-- claim: branch-routes-safe -->

## Scenarios
### Scenario 1: A feature publish does not move the default branch
**Steps:**
1. A maintainer publishes `main` with plan A, then `feat/x` with plan B, last.
2. A viewer calls `GET /security/plans/latest` and `GET /security/sarif` with no `branch`, then both with `?branch=feat/x`.

**Expected Results:**
- The unbranched reads return plan A. The `feat/x` reads return plan B. The project plan store is byte-for-byte what it was after step 1's main publish.

### Scenario 2: Concurrent publishes to one project
**Steps:**
1. Start five `put` calls to one project and branch at once with `Promise.all`, on the file backend and on pg-mem Postgres.
2. Read `latestOnBranch` for that branch.

**Expected Results:**
- The five `receivedAt` values are strictly increasing in resolution order, and the last-resolved put's record is what `latestOnBranch` returns.

### Scenario 3: A legacy record with a future client clock
**Steps:**
1. Store a record on `main` with no `receivedAt` and a `createdAt` one year ahead, then put a normal snapshot on `main`.
2. Read `latestOnBranch(project, 'main')`.

**Expected Results:**
- The stamped snapshot is returned, not the legacy one.

## Security & Data Considerations
No new data leaves the machine or is stored: the change alters which stored plan the unbranched routes serve and how the server orders what it already keeps. The receivedAt stamp is the server's clock, which removes a client-controlled input from the "newest" decision; a client cannot make its stale publish win by setting its clock ahead. The project plan store becomes a default-branch-only record, so a feature-branch publish can no longer alter the statuses or tracker references people set on main. Project scoping, redaction, rate limits and audit are unchanged. The per-project serialisation is in-process; a team server running as several replicas against one Postgres is not covered and is listed below.

## Interfaces
- CLI: unchanged. `specguard ci run [--base <ref>]`, `specguard publish [--push] [--branch <name>] [--runner <kind>]`, env `SPECGUARD_RUNNER`.
- API: unchanged shapes. `GET /api/v1/projects/:project/security/plans/latest[?branch=<b>]`, `GET /api/v1/projects/:project/security/sarif[?branch=<b>]`.
- Backend: `snapshots.put` stamps `receivedAt` inside one serialised step per project on both backends; `arrivalKey` in `backend.ts` ranks records without `receivedAt` below every stamped record.
- Registry: `publish` merges into `backend.plans(project)` only for `main`, `master` or an unbranched snapshot.
- Team-server spec: the `team-server-publish` claim is amended to say the merge applies to default-branch publishes only.

## Out of Scope
- A per-project configurable default branch. `main` then `master` stays hardcoded, as in `DEFAULT_BRANCHES` on both backends.
- Ordering of `latest(project)`, `projects()` and `prune` on either backend, which still sort by client `createdAt`. A later request moves them to arrival order.
- Serialising puts across several server processes sharing one Postgres (a database-side clock, sequence or advisory lock). pg-mem cannot exercise it; it waits for a multi-replica deployment.
- Back-filling `receivedAt` on legacy records; they simply rank below stamped ones.
- Whether a run on a command node counts as certified, proving a runner's identity, the auto-merge policy, per-branch `PATCH`, branch listing and retention routes, posting SARIF to external stores, and MCP tools for the branch routes.
