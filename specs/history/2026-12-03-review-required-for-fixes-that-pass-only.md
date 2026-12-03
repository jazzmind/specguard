---
id: 2026-12-03-review-required-for-fixes-that-pass-only
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Review required for fixes that pass only after detector feedback"
affects:
  - security-and-remediation
---
# Review required for fixes that pass only after detector feedback

## Decision

A retried fix added a no-op call only to match the detector's sanitizer list and then passed the re-scan. Detector-passing after feedback is not proof of a fix, so such items are flagged for review, never promoted to verified or auto-merged, and the feedback text now forbids detector-only calls.
