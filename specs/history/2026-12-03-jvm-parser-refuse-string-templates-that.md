---
id: 2026-12-03-jvm-parser-refuse-string-templates-that
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "JVM parser: refuse string templates that span lines"
affects:
  - jvm-manifest-bumps
---
# JVM parser: refuse string templates that span lines

## Decision

A ${ with no } on its line could hide a quote and a comment opener on the next line, so the file is refused and the line is skipped, which also keeps the scan linear.
