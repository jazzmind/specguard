---
id: 2026-12-02-brief-for-request-59-jvm-manifest-parser
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #59: JVM manifest parser timing tests prove linear behaviour by ratio, not by a one-second budget"
affects:
  - jvm-manifest-bumps
---
# Brief for request #59: JVM manifest parser timing tests prove linear behaviour by ratio, not by a one-second budget

## Prompt

JVM manifest parser timing tests prove linear behaviour without a fixed one-second budget

Split from #56 by the intake analyst.

**Outcome.** The in-process timing tests for the JVM manifest parser pass on a busy machine as reliably as on an idle one, and each still catches a parser that goes quadratic. Today `tests/core/jvm-manifest-bump-review.test.ts` asserts `Date.now() - start < 1000` in two tests (claims `jvm-manifest-bumps#pom-property-bump` and `#gradle-build-bump`), and `tests/core/jvm-manifest-bump.test.ts` does the same in two more (claim `#jvm-entry-contract`, lines near 238 and 248) on inputs close to the 1 MB size bound. These are pure functions with no spawn, so the fix is different from the hook tests: either assert a ratio (time on the full-size input against time on an input one tenth the size, taken in the same test, must stay under a modest multiple such as 20, which a quadratic parser on 1 MB cannot meet) or raise the absolute ceiling to a generous value no more than ten times today's figure, and prefer the ratio where it is stable. If the shared timing helper from the earlier hook-latency part exists, reuse it; otherwise a local helper in the test file is fine. The claim wordings state no millisecond figure, so they should need no change; if the builder finds one that does, reword it to say linear time on inputs up to the size bound and record why with `specguard history add`. Also add `tests/core/jvm-manifest-bump-review.test.ts` to the capability's `tests:` list, since it carries this capability's claim tags but no spec lists it today, then run `specguard check`.

**May touch.** Those two test files, a timing helper under `tests/helpers/`, and the `jvm-manifest-bumps` spec (its `tests:` list and, only if needed, the wording of a claim that states a time budget).

**Must not touch.** `src/core/jvm-manifest-bump.ts` or any other product code, unless a budget hides a real regression the builder can show.

**Proved by.** `npm test` run three times in a row while a CPU-heavy command runs beside it (the builder states the command), all green. For each of the four timed tests the builder shows it failing against a deliberately slowed parser (for example a temporary quadratic rescan of the input inside `classifyJvmManifest`, then reverted) and passing again once reverted.

**Stops for a person.** Removing a latency claim outright, or loosening an absolute ceiling by more than ten times its current value.

**Builds on.** The hook-latency part, only for the shared helper; it can be built independently if that helper is not yet there. Out of scope here, for a later request if wanted: the same pattern in `tests/core/redact.test.ts` (capability `requirement-history`, 1500 ms) and `tests/client/client.test.ts` (capability `team-server`, 2000 ms), which the request did not name.
