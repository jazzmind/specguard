---
id: 2026-12-04-jvm-parser-the-lockfile-decides-gradle-s
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: the lockfile decides Gradle script changes"
affects:
  - jvm-manifest-bumps
---
# JVM parser: the lockfile decides Gradle script changes

## Decision

Owner decision: the lockfile decides. A word deny-list cannot close Groovy dynamic dispatch (dynamic force, add(), map form with name first, withDependencies, strictly). A build.gradle or .kts change is classified only through a gradle.lockfile changed in the same diff; the script stays as a structural guard and its changed literals must match the lockfile diff. Limits: locking must be enabled and CI must validate resolution against the lock; hostile code already in the base branch is the repo's own; the number of refusals is uncapped.
