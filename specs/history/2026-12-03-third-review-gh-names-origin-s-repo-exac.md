---
id: 2026-12-03-third-review-gh-names-origin-s-repo-exac
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Third review: gh names origin's repo, exact ls-remote match"
affects:
  - auto-merge-gate
---
# Third review: gh names origin's repo, exact ls-remote match

## Decision

Third Opus review: every gh call for the pull request passes --repo for origin's owner/repo (an unparseable origin URL refuses), so a fork checkout's default gh repo is never used; the ls-remote answer must be exactly one line whose second column is refs/heads/<base>; spec notes that a side-branch baseBranch is governed by that branch's own config, approvals and checks.
