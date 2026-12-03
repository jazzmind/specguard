---
id: 2026-12-02-brief-for-request-8-sg-5-spec-draft-on-l
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #8: SG-5: Spec draft on large repositories — whole-file summaries, levelled clustering, resumable runs and a benchmark"
affects:
  - spec-draft-at-scale
---
# Brief for request #8: SG-5: Spec draft on large repositories — whole-file summaries, levelled clustering, resumable runs and a benchmark

## Prompt

SG-5: Spec draft on large repositories

**Outcome.** `spec draft` summarises by symbol or chunk instead of cutting a file short, clusters in levels so the number of capabilities grows with the repository, and resumes after an interruption. A benchmark reports the share of endpoints mapped to a claim, and cost.

**Lane.** Opus designs; Sonnet builds.

**May touch.** The spec-draft and spec-synthesis pipelines, their specs and tests, a benchmark under the existing benchmark layout.

**Must not touch.** Remediation, the gate, the team server.

**Proved by.** Tests on a generated fixture repository larger than the old cut-off, and a resumed run that repeats no finished step. `npm test`, `specguard check`.

**Stops for a person.** The benchmark's pass mark. No real application is named in the tree or the benchmark.

**Released** by adding the label `change-request`. Until then the foreman leaves this issue alone.

Ledger: `roadmap/work-packages.md`. Proof is the product repository's own gates, run locally or in the agent that made the change; hosted CI is not used.
