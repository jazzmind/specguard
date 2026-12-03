---
id: 2026-12-03-extension-stop-the-refresh-process-storm
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Extension: stop the refresh process storm"
affects:
  - integration-surfaces
---
# Extension: stop the refresh process storm

## Decision

Extension watcher storm: debounce (2s/10s max), single-flight refresh, watch-exclude globs (built-in matcher, no minimatch dependency), warm-up concurrency 3 with 30s freshness skip, live autoRefresh. Reason: a git worktree of ~220 spec files started thousands of CLI processes.
