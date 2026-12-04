---
id: 2026-12-04-jvm-parser-gradle-scripts-compare-litera
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: Gradle scripts compare literal coordinates only"
affects:
  - jvm-manifest-bumps
---
# JVM parser: Gradle scripts compare literal coordinates only

## Decision

Owner decision: literals only. Gradle variable resolution (val, ext, extra, delegates) is removed because a variable can be reassigned in forms the parser cannot see (ext.set, ext['v'], setProperty, extra.set, apply from). Any $ in a coordinate, a platform with a variable, and any apply from are refused; changed lines must be bare literal declarations. pom.xml property handling is unchanged: properties are declarative, a change is accounted line by line, and undefined ones are refused.
