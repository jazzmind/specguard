---
id: 2026-12-04-gate-refuses-duplicate-manifest-entries
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Gate refuses duplicate manifest entries"
affects:
  - jvm-manifest-bumps
---
# Gate refuses duplicate manifest entries

## Decision

Two jvmManifests entries for one path (after backslash and ./ normalisation) could make the gate and the lockfile pairing read different text, so the gate refuses the input.
