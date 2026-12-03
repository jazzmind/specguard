---
id: 2026-12-02-brief-for-request-46-sg-4-four-more-auto
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #46: SG-4: four more auto-merge gate inputs (finding gone, intent approved, no new transitive, trust rung), each refusing when missing"
affects:
  - auto-merge-gate
---
# Brief for request #46: SG-4: four more auto-merge gate inputs (finding gone, intent approved, no new transitive, trust rung), each refusing when missing

## Prompt

SG-4: Gate inputs: finding gone after the fix, intent approved, no new transitive packages, trust rung

**Outcome.** The auto-merge gate takes four more inputs and refuses when any is missing or false: the finding is gone when the pull request head is scanned again; the intent behind the change is approved; the change adds no new transitive package; and the change is within the trust rung configured for the repository. The gate stays off by default, and a missing input never counts as a pass.

**Lane.** Opus designs the inputs and the rung table; Sonnet builds.

**May touch.** `src/core/auto-merge-policy.ts`, the approvals reader it calls, the remediate wiring that supplies the inputs, their specs and tests.

**Must not touch.** The JVM manifest parser (`src/core/jvm-manifest-bump.ts`; its follow-ups are a separate request). The team server. No rule ever lets a new direct dependency, a major bump, or a change to CI, workflow or auth configuration merge by itself.

**Proved by.** Tagged tests: one fixture decision per input, present and absent, and per rung; a lockfile fixture with and without a new transitive package. `npm test`, `specguard check`.

**Stops for a person.** The rung table (which change classes each rung allows) and what counts as approved intent: the brief offers options and a person decides.

**Released** by adding the label `change-request`. Until then the foreman leaves this issue alone.

Ledger: `roadmap/work-packages.md`. Proof is the product repository's own gates, run locally or in the agent that made the change; hosted CI is not used.
