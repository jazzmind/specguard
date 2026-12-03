---
id: 2026-12-03-harden-the-agent-fixer-untrusted-reposit
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Harden the agent fixer: untrusted repository"
affects:
  - security-and-remediation
  - platform-foundation
---
# Harden the agent fixer: untrusted repository

## Decision

Security review found that repository-controlled settings and config could widen agent permissions or redirect the gateway key; the target repo is untrusted. The agent now runs --restricted with a tool allowlist in a disposable copy of tracked files, takes back only the target file, and bin, engine, endpoint, key variable and headers come only from environment variables or a config outside the repository. Fix targets refuse symlinks, remediation git runs without hooks, the fixer key is withheld from test and ecosystem commands, spend is charged when no result parses, and static gateway headers may not set credentials or hop-by-hop fields.
