---
id: 2026-12-03-second-review-fixes-for-the-auto-merge-g
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Second review fixes for the auto-merge gate"
affects:
  - auto-merge-gate
---
# Second review fixes for the auto-merge gate

## Decision

Second Opus review: the whole remediate.autoMerge block (enabled, denyPackages, allowMinor, trustRung) is read from the base commit, a missing or unparseable block reads as disabled; the base branch is the pull request's own base; origin/<base> must match ls-remote and the branch name must pass check-ref-format; Cargo, poetry and uv sources are tracked; limits for go.sum, no-/-/ registries and unresolved npm entries documented as fail closed.
