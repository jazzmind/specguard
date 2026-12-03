---
id: 2026-12-03-retry-a-rejected-code-fix-once-with-dete
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Retry a rejected code fix once with detector feedback"
affects:
  - security-and-remediation
---
# Retry a rejected code fix once with detector feedback

## Decision

Correct code fixes were being marked CHANGED because the model never saw why verification rejected its attempt (a taint rule that only accepts its own sanitizers, or a regressed test). A fix is now retried once with the reasons, the still-reported findings and the rule's sanitizer list, fenced as untrusted; bounded by remediate.maxFixAttempts and limited to advisory-unresolved and test-regressed.
