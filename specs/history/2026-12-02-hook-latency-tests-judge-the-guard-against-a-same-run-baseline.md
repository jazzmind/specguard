---
id: 2026-12-02-hook-latency-tests-judge-the-guard-against-a-same-run-baseline
date: 2026-12-02
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Hook latency tests judge the guard against a same-run baseline"
affects:
  - spec-first-changes
---
# Hook latency tests judge the guard against a same-run baseline

## Decision

The three hook latency tests (tests/hooks/entry.test.ts, tests/hooks/overlay.test.ts, tests/e2e/change-evidence.test.ts) moved their pass line from fixed wall-clock milliseconds to a bounded multiple of a bare node start-up measured in the same test, interleaved sample for sample, with an absolute ceiling as a backstop. Reason: on 2026-12-02 the fixed budgets failed the gate for eight unrelated requests while several jobs ran at once, and passed alone, because the time is mostly node start-up and machine load. The quiet-machine figures (about 55 ms warm, under 200 ms cold, about 50 ms per call) stay in the spec as information, not as the pass line. No product code under src/ and no hook bundle changes.
