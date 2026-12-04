---
id: 2026-12-04-jvm-parser-own-directory-lockfile-only-g
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: own-directory lockfile only; gate trusts only changed files"
affects:
  - jvm-manifest-bumps
---
# JVM parser: own-directory lockfile only; gate trusts only changed files

## Decision

A subproject script is judged only by the gradle.lockfile in its own directory, never the root one. The gate passes only manifest texts that are in changedFiles, and a changed manifest with no supplied text is refused.
