---
id: 2026-12-02-brief-for-request-51-unbranched-plan-and
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #51: Unbranched plan and SARIF reads serve the default branch, and newest-per-branch is stamped by the server in one serialised step on both backends"
affects:
  - gate-publish-anywhere
---
# Brief for request #51: Unbranched plan and SARIF reads serve the default branch, and newest-per-branch is stamped by the server in one serialised step on both backends

## Prompt

Newest per branch is the server's arrival order, and an unbranched read is the default branch

Split from #39 by the intake analyst.

Outcome: a consumer such as Defense Command that omits `?branch=` gets the default branch's findings, and "newest" on a branch is always decided by the server, never by a client clock. Two defects to close. (1) `GET /security/sarif` and `/security/plans/latest` without `branch` serve `project.plans.read('latest')` (`src/server/central/branch-routes.ts`), but `centralRegistry.publish` in `src/server/central/registry.ts` merges the plan of every published snapshot into that project plan store whatever its branch, so a maintainer-token publish from `feat/x` changes what the unbranched read returns, although the spec says it serves the default branch. The existing claim test publishes `main` last and so cannot tell the two apart. (2) The Postgres `put` in `src/server/central/pg-backend.ts` reads the newest `received_at` and then inserts with no lock or transaction, while the file backend wraps the same steps in `serially`; two concurrent publishes can get the same stamp, and `arrivalKey` in `backend.ts` then breaks the tie by `id`, which starts with the client's `createdAt`. `arrivalKey` also ranks a legacy snapshot with no `receivedAt` by its client `createdAt`, so a client clock ahead of the server outranks newer publishes until its timestamp passes.

What it may touch: `src/server/central/branch-routes.ts`, `registry.ts`, `pg-backend.ts`, `file-backend.ts`, `backend.ts`; the `newest-per-branch-storage`, `branch-plan-route` and `branch-sarif-route` requirements in `specs/capabilities/gate-publish-anywhere.md`; the team-server spec where the registry's merge rule is stated; `tests/server/branch-routes.test.ts` and `tests/server/branch-backend-contract.test.ts`. For (1), choose one of: resolve the unbranched read from the default branch's newest snapshot, or merge only default-branch publishes into the project plan store. Prefer the second so `PATCH` on plan items, which the spec keeps default-branch only, keeps working on the same store. For (2), stamp `receivedAt` inside the insert in one serialised step (an in-process `serially` per project plus a transaction, or a database-side clock or sequence), and rank records without `receivedAt` below every record that has one. Note the Postgres contract tests run on pg-mem, which does not support advisory locks, so pick a mechanism the test can exercise.

How it is proved: with `npm test`. Add a route test that publishes `main`, then a feature branch last, and asserts the unbranched SARIF and plan reads still return main's plan while `?branch=feat/x` returns the feature plan. Extend the branch backend contract test, which already runs against both the file backend and pg-mem Postgres, with concurrent `Promise.all` puts to one project asserting strictly increasing `receivedAt` and that the last resolved put is the newest, and with a stored record lacking `receivedAt` and a future `createdAt` that must not outrank a newer stamped record. Tag each test with the claim it proves. `specguard check` must report no new gaps.

Builds on: nothing in parts 1 or 2. Part 4 builds on this one.
