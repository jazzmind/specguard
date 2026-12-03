---
id: 2026-12-03-gateway-call-labels
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Gateway call labels"
affects:
  - platform-foundation
---
# Gateway call labels

## Decision

Route all model calls through an organization's AI gateway with per-call attribution headers (run, repo, phase, rule, category, severity, item), so cost and findings can be attributed per run, phase and rule. Values are sanitized (printable ASCII, 128 chars, no CR/LF); bedrock SigV4 providers get none; llm.baseUrl is now honored for anthropic.
