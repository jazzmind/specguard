---
id: 2026-12-04-jvm-parser-refuse-stray-slashes-and-allo
date: 2026-12-04
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: refuse stray slashes and allow-list changed Gradle lines"
affects:
  - jvm-manifest-bumps
---
# JVM parser: refuse stray slashes and allow-list changed Gradle lines

## Decision

Slashy and dollar-slashy strings can hide comment openers, so any slash outside strings and comments refuses the file. Every changed Gradle line must be a bare dependency declaration or version assignment, so a comment trick on a changed line can never count as live.
