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

Follow-up from review: workspace rollup records use partialRecord; schema errors go through one formatter (src/core/zod-format.ts) that names the received value for enum and literal failures and reports a rejected record key's own message; the test.layers key check names the valid layers. Plugin `mcpParams` must now be zod 4 schemas: a plugin that builds them with zod 3 is not registered on the MCP server, and the reason is logged (documented in the plugins guide). The plugin manifests were brought to 0.7.4 to match the package.

Second review: schema error text must not echo secrets. A rejected value is shown only when it is a short scalar, clipped to 60 characters and masked by the secret redactor; an object or array is named by type. Whole messages (including record keys) are masked and capped at 300 characters. An own `__proto__` key in test.layers and output-locations is rejected rather than dropped. The test.layers key check is a key schema, so it reports next to other errors in the block.

Third review: readOutputLocations uses safeParse and throws ConfigInvalidError through the shared formatter (it threw a raw ZodError that echoed unknown keys and app names); `safeEcho` masks before it clips so no fragment of a secret survives; the snapshot parse error goes through it too.
