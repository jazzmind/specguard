---
id: 2026-12-03-fix-verification-evidence-and-plan-diff
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Fix verification evidence and plan diff"
affects:
  - security-and-remediation
---
# Fix verification evidence and plan diff

## Decision

A fix is only 'verified' with evidence that the target finding is gone, no new findings (secrets included) appeared, and tests behave the same. Re-scans run Semgrep and gitleaks on the patched tree; a missing detector is a warning, never a pass. Findings are compared as multisets keyed by detector, rule, path and message because fingerprints carry an occurrence index and are unreliable with duplicate hits. Code fixes now install dependencies in their worktree so patched tests can run. security plan diff compares two plans; --verify is opt-in.
