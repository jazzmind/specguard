---
id: 2026-12-03-cut-an-over-long-triage-rationale-instea
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Cut an over-long triage rationale instead of rejecting the answer"
affects:
  - security-and-remediation
---
# Cut an over-long triage rationale instead of rejecting the answer

## Decision

A fast model sometimes writes a rationale longer than the 500-character limit. The schema rejected the whole answer, so a valid verdict was discarded and the finding was left untriaged and unfixed in an end-to-end run. The rationale is now cut to 500 characters; verdict, fixable and confidence are unaffected.
