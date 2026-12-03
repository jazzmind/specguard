---
id: 2026-12-03-publish-serialised-and-arrival-ordered
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Serialise publish end to end and order snapshots by arrival"
affects:
  - gate-publish-anywhere
---
# Serialise publish end to end and order snapshots by arrival

## Decision

Review of the newest-per-branch change found two gaps. First, the registry's plan-store read-merge-write ran after the serialised put, so two racing main publishes could leave the plan store on the older one while `?branch=main` served the newer. The registry now runs put, merge and prune as one step per project. Second, `latest` and prune still sorted by the client's `createdAt`, so a publisher with a slow clock could have a fresh snapshot pruned. Both backends now order records by the arrival key (stamped by receivedAt, unstamped below stamped). Which branches merge into the plan store is unchanged.

Second review: PATCH on a plan item went through `plans.update`, outside the publish step, so a publish that had read the plan could write its stale merge over a status the PATCH had just saved and acknowledged. PATCH now runs inside the same per-project step (`ProjectSource.exclusive`), and `write` is revision-checked on Postgres and serialised with `update` on the file store. Test: a PATCH fired between a publish's read and write survives, on both backends.
