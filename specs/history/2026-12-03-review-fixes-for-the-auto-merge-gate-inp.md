---
id: 2026-12-03-review-fixes-for-the-auto-merge-gate-inp
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Review fixes for the auto-merge gate inputs"
affects:
  - auto-merge-gate
---
# Review fixes for the auto-merge gate inputs

## Decision

Opus review of SG-4: a manifest change must come with a readable same-ecosystem lockfile that also changed; aliased packages read as their target and a changed source counts as new; advisory ids compare upper-cased; the re-scan must have run the detector that reported the item; approvals, the trust rung and the lockfile baseline come from the base branch commit (git show), and a worktree not started at that commit is refused; pnpm v5 peer suffixes no longer garble names. Signed-commit verification is deliberately not built: an approval file's author is not verified, so method pr approvals are the trustworthy kind.
