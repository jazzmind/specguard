---
id: 2026-12-03-migrate-zod-3-to-zod-4
date: 2026-12-03
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Migrate zod 3 to zod 4"
affects:
  - platform-foundation
---
# Migrate zod 3 to zod 4

## Decision

Upgrade zod from ^3.25.76 to ^4.6.7. Parsed config, workspace, contract, catalog, snapshot and API values are unchanged for the same input (pinned by tests/regression/zod-behaviour.test.ts); only validation message wording changes. Config llm and the feature catalog's tests block use prefault so inner defaults still apply; enum-keyed records use partialRecord to stay non-exhaustive. Reason: zod 3 is the legacy line, and the AI SDK and MCP SDK both support 4.
