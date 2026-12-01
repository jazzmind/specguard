---
id: 2026-12-01-brief-for-request-7-sg-3-the-auto-merge
date: 2026-12-01
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #7: SG-3: the auto-merge gate reads Maven and Gradle manifests and classifies their version bumps"
affects:
  - jvm-manifest-bumps
---
# Brief for request #7: SG-3: the auto-merge gate reads Maven and Gradle manifests and classifies their version bumps

## Prompt

SG-3: Maven and Gradle files in the auto-merge manifest list, with a version-bump parser

**Outcome.** The auto-merge gate recognises `pom.xml`, `build.gradle`, `build.gradle.kts` and `gradle.lockfile` as manifests, and can tell a patch bump from a minor or major one in each.

**May touch.** `src/core/auto-merge-policy.ts`, a new parser beside it, their specs and tests.

**Must not touch.** The gate's other inputs (SG-4 follows this package in the same file).

**Proved by.** Tagged tests over fixture diffs: patch, minor, major, a property-held version, and a new dependency, which is never a bump. `npm test`, `specguard check`.

**Stops for a person.** Version ranges and BOM imports the parser cannot classify: it refuses them, and a person decides whether to widen it.

**Released** by adding the label `change-request`. Until then the foreman leaves this issue alone.

Ledger: `roadmap/work-packages.md`. Proof is the product repository's own gates, run locally or in the agent that made the change; hosted CI is not used.
