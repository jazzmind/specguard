---
id: 2026-12-04-jvm-parser-trust-only-plain-top-level-ve
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: trust only plain top-level version variables; refuse backslash-newline in strings"
affects:
  - jvm-manifest-bumps
---
# JVM parser: trust only plain top-level version variables; refuse backslash-newline in strings

## Decision

Variables were resolved by name across scopes, so a same-named variable in a block or a delegated one could stand in for the real one. A variable used by a dependency must now be defined once at top level and not delegated. A backslash before a newline in a string refuses the file.
