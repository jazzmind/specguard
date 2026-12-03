---
id: 2026-12-02-brief-for-request-52-the-team-server-val
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #52: The team server validates runner and branch as strictly as the CLI, and docs/team-server.md describes the branch routes and runner flags"
affects:
  - gate-publish-anywhere
---
# Brief for request #52: The team server validates runner and branch as strictly as the CLI, and docs/team-server.md describes the branch routes and runner flags

## Prompt

The server validates runner and branch as strictly as the CLI, and the docs describe the routes and flags

Split from #39 by the intake analyst.

Outcome: a direct POST with a maintainer token cannot put free text or extra fields into snapshot metadata that the branch routes echo to viewers, and an integrator can learn the routes and flags from `docs/team-server.md` instead of the spec. Today the CLI limits `SPECGUARD_RUNNER_HOST` to a host-label pattern (`HOST_LABEL` in `src/core/runner.ts`), but the server's `SnapshotSchema` in `src/core/snapshot.ts` takes `runner` as a `looseObject` with `host: z.string().max(64)` and no pattern, keeps arbitrary extra keys, and leaves `branch` an unconstrained string; `GET /security/plans/latest?branch=` returns the runner object verbatim. Separately, `docs/team-server.md` says nothing about `?branch=`, the 400 for an empty branch, the 404 for an unknown branch, the `runner: {kind: 'unknown'}` fallback, `--runner`, `SPECGUARD_RUNNER` or `SPECGUARD_RUNNER_HOST`, and the spec's Interfaces section omits `SPECGUARD_RUNNER_HOST` too.

What it may touch: `src/core/snapshot.ts` (export and reuse `HOST_LABEL` from `src/core/runner.ts`; make `runner` a strict object with `kind` from `GATE_RUNNER_KINDS` and `host` matching the pattern; bound `branch` to a sane length and to characters git accepts in a ref name, with no control characters or whitespace), the server's publish path so an invalid snapshot answers 400 and stores nothing, `docs/team-server.md`, and the `runner-kind-recorded` and Interfaces text in `specs/capabilities/gate-publish-anywhere.md`. A stored snapshot without `runner` must still read as `kind: unknown`, and every value the CLI already produces must still be accepted.

How it is proved: with `npm test`. Add tests (in `tests/server/branch-routes.test.ts` or `tests/server/hardening.test.ts`) that POST a snapshot with a runner host containing a space or a path, with an extra key inside `runner`, and with a branch over the length bound or containing a control character, and assert 400 with nothing stored and the newest snapshot per branch unchanged; and that a snapshot with a valid host and a snapshot without `runner` are still accepted and read back correctly. Tag each test with the claim it proves. The documentation is checked by reading: `docs/team-server.md` must describe both branch routes with their 400 and 404 answers, the runner kinds and the `unknown` fallback, and the three runner flags and variables, and `specguard check` must report no new gaps.

Builds on: part 3, so the docs describe the settled unbranched-read behaviour and the arrival-order rule.
