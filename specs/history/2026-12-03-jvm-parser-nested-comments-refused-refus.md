---
id: 2026-12-03-jvm-parser-nested-comments-refused-refus
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: nested comments refused, refusal text capped at the source"
affects:
  - jvm-manifest-bumps
---
# JVM parser: nested comments refused, refusal text capped at the source

## Decision

Nested block comments are ambiguous between Groovy and Kotlin, so any /* inside a block comment refuses the file. Collector.refuse caps every reason and package field, and quote() wraps package names, so no input can inflate refusal or gate text. CONSTRAINT and DEP stop at quotes and newlines to stay linear.
