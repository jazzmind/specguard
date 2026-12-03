---
id: 2026-12-03-extension-refresh-throttle-review-fixes
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Extension refresh throttle: review fixes"
affects:
  - integration-surfaces
---
# Extension refresh throttle: review fixes

## Decision

Review fixes: freshness skip depends on overlay registry/env/resolved config and is bypassed by manual refresh; warm entries recorded after resolve with shared in-flight promise; dashboard watcher filtered and single-flight; CLI refresh timeout 60s; segment-based bounded glob matcher with cache.
