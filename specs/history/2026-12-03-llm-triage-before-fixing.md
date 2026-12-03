---
id: 2026-12-03-llm-triage-before-fixing
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "LLM triage before fixing"
affects:
  - security-and-remediation
---
# LLM triage before fixing

## Decision

Cheap-model triage filters false positives before spending on fixes, but only humans dismiss findings: a verdict can move an item open to planned and order work for security fix --triaged, never to wont-fix.
