---
id: 2026-12-02-brief-for-request-58-hook-latency-tests
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #58: Hook latency tests judge the edit guard against a same-run node start-up baseline instead of a fixed wall-clock budget"
affects:
  - spec-first-changes
---
# Brief for request #58: Hook latency tests judge the edit guard against a same-run node start-up baseline instead of a fixed wall-clock budget

## Prompt

Hook latency tests judge the guard against a baseline measured in the same run, not a fixed wall-clock budget

Split from #56 by the intake analyst.

**Outcome.** The three hook timing tests pass on a busy machine as reliably as on an idle one, and each still catches a real slowdown of the edit guard. Today `tests/hooks/entry.test.ts` (claim `spec-first-changes#hook-speed`, median of 5 spawned runs under 1000 ms), `tests/e2e/change-evidence.test.ts` (claim `spec-first-changes#e2e-hook-latency`, p50 under 200 ms and p95 under 500 ms over 30 spawned processes) and `tests/hooks/overlay.test.ts` (claim `integration-surfaces#hook-overlay`, one warm call under 1000 ms) assert absolute wall-clock numbers on a spawned node process. On 2026-12-02 they failed the gate for eight unrelated requests while several jobs ran at once, and passed alone.

**What to build.** Add one small shared helper under `tests/helpers/` (for example `timing.ts`, no spec owns that folder except `overlay-fixture.ts`) that measures a run against a baseline taken in the same test: for a spawned hook, the baseline is a bare `node -e ''` spawn (or the cold index rebuild) timed the same way, and the assertion is a ratio with headroom (for example warm decision at most N times the bare spawn, N chosen from measurements on a loaded machine) plus a generous absolute ceiling no more than ten times today's figure. Each of the three tests uses the helper. Keep the printed latency line in the e2e test so a person can still read the real numbers. Reword the two `spec-first-changes` claims and, if its wording states a number, the `integration-surfaces#hook-overlay` claim, so the requirement says what the test proves: the guard answers from the cached index with no model and no network, within a bounded multiple of process start-up, with the quiet-machine figures kept as information, not as the pass line. Record the reason with `specguard history add` and run `specguard check`.

**May touch.** Those three test files, `tests/helpers/hook-repo.ts`, a new helper under `tests/helpers/`, and the wording of the three claims named above.

**Must not touch.** Product code under `src/`, the committed hook bundle, or any other test, unless a budget hides a real regression the builder can show.

**Proved by.** `npm test` run three times in a row while a CPU-heavy command runs beside it (the builder states the command, for example one busy `node -e 'for(;;){}'` per CPU core), all green. For each of the three claims the builder shows the new test failing against a deliberately slowed code path (for example a temporary synchronous sleep of a few hundred milliseconds in the hook entry before deciding, rebuilt into the bundle, then reverted) and passing again once reverted.

**Stops for a person.** Removing any of the three latency claims outright, or loosening an absolute ceiling by more than ten times its current value.

**Builds on.** Nothing; this is the first part.
