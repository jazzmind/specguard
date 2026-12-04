---
id: 2026-12-03-tree-equal-import-demotes-unverified-can
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Tree-equal import demotes unverified candidate rows to local (second review of request #49)"
affects:
  - proof-store
---
# Tree-equal import demotes unverified candidate rows to local (second review of request #49)

## Decision

The tree-equal import in ci run replaces the candidate note's header with CI's, so rows would borrow that header and read as ci. importNote now demotes every imported row to local unless the candidate passed check-run verification, the same rule as the CI merge. Until verified notes are passed through, a CI-on-CI merge also demotes the earlier CI rows: the cost of failing closed.
