---
id: 2026-12-04-jvm-parser-refuse-code-that-changes-what
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: refuse code that changes what resolves"
affects:
  - jvm-manifest-bumps
---
# JVM parser: refuse code that changes what resolves

## Decision

A literal coordinate is not the resolved version when resolutionStrategy, force, eachDependency, substitution, constraints, allprojects/subprojects, a duplicate declaration, or a pom profile can decide it. These are refused as whole words in code, and a committed gradle.lockfile is the stronger evidence.
