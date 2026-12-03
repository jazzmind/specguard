---
id: 2026-12-02-brief-for-request-50-a-local-specguard-c
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #50: A local `specguard ci run` that cannot find a base fails closed, names `--base`, and writes no proof note"
affects:
  - gate-publish-anywhere
---
# Brief for request #50: A local `specguard ci run` that cannot find a base fails closed, names `--base`, and writes no proof note

## Prompt

A local gate run that cannot find a base fails closed instead of judging nothing

Split from #39 by the intake analyst.

Outcome: when `specguard ci run` runs outside GitHub Actions and no base can be resolved, it says why and exits non-zero. Today in `src/pipelines/ci-run.ts` (around lines 535 to 553) a local run calls `resolveChangeBase`; when that fails and `--base` was not given, `localBase` stays undefined, `pr` is undefined, `judging` is false, and the run writes a packet and exits by the non-judging path without logging that the change was never compared with a base. Only the `--base` failure path logs and exits non-zero. The spec claim `ci-run-off-actions` in `specs/capabilities/gate-publish-anywhere.md` says the base is `--base`, else the merge base with the default branch, and the exit is the packet's gate verdict. A gate that quietly judges nothing is fail-open, and a single-branch or shallow clone on a command node hits this path.

What it may touch: `src/pipelines/ci-run.ts` (owned by integration-surfaces; add it to the gate-publish-anywhere spec's `sources` since the claim lives there), the `ci-run-off-actions` requirement text in `specs/capabilities/gate-publish-anywhere.md`, and `tests/pipelines/ci-run-local.test.ts`. The run must log the resolver's error, name `--base` as the remedy, set a non-zero exit code (the existing `ExitCode.InternalError` matches the `--base` failure path), and write no proof note for the commit. A `--dry-run` may still write the packet with a recorded limit, but the exit must not be 0.

How it is proved: with `npm test`. Add a test in `tests/pipelines/ci-run-local.test.ts` that runs the pipeline in a repository with no configured default branch (and one that is single-branch so the merge base is absent), without `--base`, and asserts a non-zero exit, a log line naming `--base`, and no note under the local notes ref. Keep the existing happy-path tests green. Tag the test with the `ci-run-off-actions` claim (or a new claim if the builder splits the requirement). `specguard check` must report no new gaps.

Builds on: nothing. Independent of part 1.
