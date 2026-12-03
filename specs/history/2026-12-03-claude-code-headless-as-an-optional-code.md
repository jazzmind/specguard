---
id: 2026-12-03-claude-code-headless-as-an-optional-code
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Claude Code headless as an optional code-fix engine"
affects:
  - security-and-remediation
---
# Claude Code headless as an optional code-fix engine

## Decision

Use a coding-agent CLI (headless claude -p) as an optional remediation engine so code fixes can use repo context beyond the single file, routed through a configurable Anthropic-compatible gateway. It runs with an allowlisted environment, a temporary config dir, restricted tools and one editable file; the existing write allowlist still rejects anything else.
