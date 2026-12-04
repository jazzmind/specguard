---
id: 2026-12-03-jvm-parser-fail-closed-on-templates-with
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: fail closed on templates with quotes and triple quotes; bound gate package text"
affects:
  - jvm-manifest-bumps
---
# JVM parser: fail closed on templates with quotes and triple quotes; bound gate package text

## Decision

A quote inside a string template or a triple-quoted string could hide a comment opener, so such files are refused. A package name over 120 characters is refused rather than reported as a change, and the gate quotes package and version text.
