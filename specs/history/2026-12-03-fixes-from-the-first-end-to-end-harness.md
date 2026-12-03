---
id: 2026-12-03-fixes-from-the-first-end-to-end-harness
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Fixes from the first end-to-end harness run"
affects:
  - security-and-remediation
---
# Fixes from the first end-to-end harness run

## Decision

Fixes from the first end-to-end harness run: security fix no longer dirties its own tree; the operator run label wins and the internal id goes in x-specguard-remediation; the junit parser reads testcases directly under testsuites; --item narrows the executor; secrets are refused by category and by file; Semgrep rule sets are configurable and shared by scan and re-scan; plan diff takes files; exit codes documented.
