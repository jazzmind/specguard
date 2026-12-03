---
id: 2026-12-03-bound-what-a-file-sends-and-resume-keys
date: 2026-12-03
kind: decision
author: "Claude"
source: manual
title: "Bound what a file sends in spec draft, and key resume on settings and the map"
affects:
  - spec-draft-at-scale
---
# Bound what a file sends in spec draft, and key resume on settings and the map

## Decision

A review of the large-repository draft found that reading each file whole left nothing limiting what one file could send. The draft now cuts an over-long line by character count, summarises at most 40 pieces of a file, and skips files over 1,000,000 characters or with a NUL byte in their first 8 KB, logging each skip. Levelled clustering folds tiny areas together and caps the area count at twice the upper capability target. Saved progress now matches only when the draft settings agree and clears its list of written specs when the capability map changes. The benchmark writes its report to a temporary directory unless `SPECGUARD_BENCHMARK_WRITE=1`, and the spec states that it measures the plumbing, not draft quality. A lock between concurrent runs is a known limit and was not added.

A second review tightened this: the size limit counts bytes and is checked from the file's size before it is read (also when the inventory is hashed); `maxPiecesPerFile: 1` no longer sends the whole file; the limits have hard ceilings (5,000,000 bytes, 200 pieces) with a warning; area merging stops before an area would exceed the level threshold; and the synthesis outline's header shows the total number of parts.
