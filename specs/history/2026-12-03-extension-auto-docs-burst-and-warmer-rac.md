---
id: 2026-12-03-extension-auto-docs-burst-and-warmer-rac
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Extension auto-docs burst and warmer race fixes"
affects:
  - integration-surfaces
---
# Extension auto-docs burst and warmer race fixes

## Decision

Auto-docs burst must pass --spec per spec (bare docs is refused by the CLI); cap 20, concurrency 2, honest pass/fail log. Warm signature taken before resolve; process-tree kill on CLI timeout; linear wildcard matcher over the full path.
