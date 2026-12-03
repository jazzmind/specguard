---
id: 2026-12-03-second-hardening-pass-env-files-in-repo
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Second hardening pass: env files, in-repo config, suppression and untrusted mode"
affects:
  - security-and-remediation
  - platform-foundation
---
# Second hardening pass: env files, in-repo config, suppression and untrusted mode

## Decision

A follow-up review showed repo env files, in-repo config and suppression markers could bypass the fixer trust model and verification. Env files can no longer set SPECGUARD_*/endpoint/loader variables; a config counts as trusted only outside the git toplevel (extends included); SPECGUARD_CONFIG outside the repo supplies a trusted layer for llm/remediate keys while the repo's own config still wins resolution; the LLM layer distrusts repo endpoint/key/headers/budget for security pipelines (all pipelines under SPECGUARD_UNTRUSTED_REPO=1) so non-security workflows keep working; triage reads and plan selection are symlink- and tracked-file-safe; rescans disable nosemgrep and gitleaks suppression and reject added suppression markers; --untrusted adds an allowlisted-env, no-install-scripts, process-group mode (not a sandbox).
