---
id: 2026-12-02-local-gate-run-without-a-base-fails-closed
date: 2026-12-02
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "A local `ci run` with no resolvable base fails closed"
affects:
  - gate-publish-anywhere
---
# A local `ci run` with no resolvable base fails closed

## Decision

In the local branch of `runCi` (`src/pipelines/ci-run.ts`), a failed `resolveChangeBase` now ends the run whether or not `--base` was given. It logs the resolver's error (which names the refs tried), logs `--base <ref>` as the remedy, sets `ExitCode.InternalError`, and returns before tests, packet or proof note.

## Why

A local run with no base used to skip the comparison, run every claim's tests, write a proof note for the commit and exit 0. Nothing said the change was never judged. That is fail-open on a command node's single-branch clone. The same exit code as the `--base` failure path keeps one meaning: the run could not do its job. This is a behaviour change for the next patch release notes.

Proved by `tests/pipelines/ci-run-local.test.ts` (claim `ci-run-no-base-fails-closed`), with and without `--dry-run`.
