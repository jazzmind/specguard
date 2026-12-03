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

Review follow-up: the multiple is 3 (the reviewer measured ratios of 1.8 to 2.0 quiet and 1.8 to 2.1 under 18 busy loops), applied to the medians. A fixed margin of 100 ms is applied to the fastest sample of each series, not the medians: load scales the hook and bare node start-up together, so a margin on medians would fail an unchanged hook once the baseline passes about 100 ms. On a quiet machine the hook already sits 30 to 35 ms above the baseline, so the margin catches a regression above roughly 100 ms minus that gap. The entry and overlay ceilings are five times their old budgets, the e2e ceilings ten times.
