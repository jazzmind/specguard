---
id: 2026-12-03-row-origin-never-ranks-above-its-header
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Row origin never ranks above its header; CI demotes unverified notes on merge (review of request #49)"
affects:
  - proof-store
---
# Row origin never ranks above its header; CI demotes unverified notes on merge (review of request #49)

## Decision

A row in a local-header note is local whatever it claims, in both expandNote and the merge stamp. Across origins a failure wins, then ci beats local, so a self-set ingestedAt cannot hide a CI failure. CI merging a note it has not verified through its check run merges that note's rows as local, because CI signs the merged bytes and must vouch only for its own run. Evidence-source counts read a missing origin as local and count rows by origin rather than by header.
