---
id: 2026-12-03-plan-merge-on-publish-is-atomic
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Plan merge on publish is atomic"
affects:
  - gate-publish-anywhere
---
# Plan merge on publish is atomic

## Decision

Publish merges a plan into the store as an atomic read-modify-write (update for an existing id, create for a new one) on both backends, instead of read, merge, then a write that re-read its own revision and so let the last write win. A store that keeps failing makes publish reject, saying the plan was not merged, so the caller republishes.
