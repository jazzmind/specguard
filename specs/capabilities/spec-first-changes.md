---
id: spec-first-changes
kind: capability
title: Spec-First Changes
parent: system
value: A change goes spec, tests, red, code, green, validated in that order, with enforcement set per capability, so a requirement is approved before it is built, its tests are seen failing before the code exists, and review sees a packet of what changed and what was proven instead of reading code.
status: active
# Amendment for request 58. The existing frontmatter stays; only these entries are added or changed.
sources:
  - (unchanged; no product code under src/ or the committed hook bundle changes)
tests:
  - "tests/hooks/entry.test.ts"
  - "tests/e2e/change-evidence.test.ts"
  - "tests/helpers/timing.ts"   # new shared helper; listed so `specguard check` sees it owned
history:
  - 2026-12-02-hook-latency-tests-judge-the-guard-against-a-same-run-baseline   # new, written with `specguard history add`
  - 2026-12-02-brief-for-request-58-hook-latency-tests
---

# Spec-First Changes (amendment: hook latency is judged against a same-run baseline)

## Problem & Value

The edit guard is a bundled node script that the host coding agent spawns before every edit, so its speed is part of the contract: a slow guard makes every edit slow. Three tests prove that speed, but they assert fixed wall-clock numbers (a 1000 ms median in `tests/hooks/entry.test.ts`, 200 ms p50 and 500 ms p95 in `tests/e2e/change-evidence.test.ts`, one warm call under 1000 ms in `tests/hooks/overlay.test.ts`) on a spawned process whose cost is mostly node start-up and machine load, not the guard. On 2026-12-02 they failed the gate for eight unrelated requests while several jobs ran at once, and passed alone. The requirement the tests should prove is that the guard answers from its cached index with no model and no network, costing only a bounded amount beyond starting node. Measuring a bare node spawn in the same run, the same way, and asserting a ratio with headroom keeps the tests honest on a busy machine while still catching a real slowdown. The quiet-machine figures stay in the spec as information for a reader, not as the pass line.

Nothing in the product changes. The committed hook bundle under `plugins/specguard/hooks/dist/` and all code under `src/` are untouched.

## Users & Journeys

- A builder runs `npm test` while other jobs load the machine: the three latency tests pass, and the e2e test still prints the real numbers.
- A builder slows the guard by mistake (for example a synchronous wait or a heavy import in the entry): the three tests fail with a message that shows the hook times and the baseline times in milliseconds.
- A reviewer reads the claims and learns what is proven: a bounded multiple of process start-up, no model, no network, with the quiet-machine figures as context.

## Requirements

- [ ] A shared helper at `tests/helpers/timing.ts` measures a bare node start-up baseline in the same test as the hook runs: each baseline sample is `spawnSync(process.execPath, ['-e', ''])` timed with `performance.now()` exactly as `runBundle` in `tests/helpers/hook-repo.ts` times the hook, with the same `env` shape, and the baseline samples are interleaved one-for-one with the hook samples so a load change during the test moves both series <!-- claim: hook-latency-baseline -->
- [ ] The helper's assertion is relative with an absolute backstop: it takes the hook series and the baseline series, compares the hook median to the baseline median and, when asked, the hook 95th percentile to the baseline 95th percentile, and passes only when each hook figure is at most a named multiple of its baseline figure and also under a named absolute ceiling; the multiple and the ceilings are exported constants with a comment that records the loaded-machine measurements they were chosen from, the multiple is no more than 4, and no ceiling is more than ten times the figure it replaces (5000 ms for the entry and overlay tests, 2000 ms p50 and 5000 ms p95 for the e2e test) <!-- claim: hook-latency-ratio -->
- [ ] When the helper's assertion fails, the message shows both series in whole milliseconds, their medians and 95th percentiles, the multiple and the ceiling, so a person can tell a slow guard from a slow machine from the test output alone <!-- claim: hook-latency-failure-message -->
- [ ] The helper's judgement is proven in-process with stubbed timings in `tests/hooks/entry.test.ts`: a hook series about 300 ms above a baseline series of tens of milliseconds fails the assertion, a hook series within the multiple passes, and a series within the multiple but above the absolute ceiling fails <!-- claim: hook-latency-helper-judgement -->
- [ ] The hook decides with no model and no network, answering from a warm index within a bounded multiple of bare node start-up: the median of five warm spawned runs is at most the helper's multiple of the median of five interleaved bare spawns and under 5000 ms; a cold run that rebuilds the index for a small repository is timed and printed but not asserted beyond the same ceiling (about 55 ms warm and under 200 ms cold on a quiet machine, kept as information) <!-- claim: hook-speed -->
- [ ] With a change open and red recorded, the guard answers from its cached index for allow and deny alike within a bounded multiple of bare node start-up: over 30 spawned calls alternating an owned and an unowned file, interleaved with 30 bare spawns, the hook p50 and p95 are at most the helper's multiple of the baseline p50 and p95 and under 2000 ms and 5000 ms respectively, and the test prints one line with the index-rebuild time, the hook p50 and p95 and the baseline p50 and p95 in milliseconds (about 50 ms per call on a quiet machine, kept as information) <!-- claim: e2e-hook-latency -->
- [ ] In overlay mode the warm guard is judged the same way through the shared helper, not an absolute budget: in `tests/hooks/overlay.test.ts` the median of five warm calls is at most the helper's multiple of the median of five interleaved bare spawns and under 5000 ms, with the decision still `deny`; the `integration-surfaces#hook-overlay` claim wording is unchanged because it states no number, and only the test's title and body change <!-- claim: hook-overlay-latency-uses-baseline -->
- [ ] The reason for the rewording is recorded as a history entry written with `specguard history add`, listed in this spec's `history`, saying that the pass line moved from fixed milliseconds to a same-run baseline because of the 2026-12-02 gate failures under load, and that the quiet-machine figures were kept as information; `specguard check` passes after the change with no new unowned files, untested requirements or drift <!-- claim: hook-latency-history-recorded -->

## Scenarios

### Scenario 1: busy machine, unchanged guard
**Steps:**
1. Start one `node -e 'for(;;){}'` per CPU core.
2. Run `npm test` three times in a row.
3. All three latency tests pass each time; the e2e test prints its latency line with both series.

### Scenario 2: a deliberately slowed guard
**Steps:**
1. Add a synchronous wait of about 300 ms to `src/hooks/entry.ts` before the decision and rebuild the bundle with `npm run build:hook`.
2. Run the three test files on a quiet machine: each latency test fails, and the message shows the hook series far above the baseline series.
3. Revert the wait, rebuild the bundle, run again: all pass and the committed bundle is byte-identical to before.

## Out of Scope

- Any change to product code under `src/`, to the committed hook bundle, or to `scripts/build-hook-bundle.mjs`.
- Removing any of the three latency claims, or loosening an absolute ceiling beyond ten times its current value (either stops for a person).
- Changing other timing-sensitive tests in the suite, the vitest `testTimeout`, or the test runner's parallelism.
- A benchmark mode, a performance history, or publishing latency figures to the team server.
- Judging the in-process decision time of `decide()` separately from the spawned process.
