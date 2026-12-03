---
id: 2026-12-03-select-tests-for-code-fixes-by-reverse-i
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Select tests for code fixes by reverse import"
affects:
  - security-and-remediation
---
# Select tests for code fixes by reverse import

## Decision

Code fixes in repositories without claim tags never selected a test, so they could never be verified, and JUnit file paths were absolute or missing so they could not match import lists. A code fix now selects the tests that import the changed file (directly or within three hops), and absolute test file paths are made repo-relative.
