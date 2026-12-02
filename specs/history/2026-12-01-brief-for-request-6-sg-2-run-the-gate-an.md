---
id: 2026-12-01-brief-for-request-6-sg-2-run-the-gate-an
date: 2026-12-01
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #6: SG-2: Run the gate and publish its plan and proof from anywhere, and serve the newest plan and SARIF for each branch to read-only callers"
affects:
  - gate-publish-anywhere
---
# Brief for request #6: SG-2: Run the gate and publish its plan and proof from anywhere, and serve the newest plan and SARIF for each branch to read-only callers

## Prompt

SG-2: A gate run outside hosted CI publishes its plan and proof (C1)

**Outcome.** `ci run` and `publish` work from a laptop, a cloud agent or a command node, and the team server serves the newest remediation plan and SARIF file for a project and branch to a read-only caller.

**Lane.** Opus designs; Sonnet builds.

**May touch.** The team server's routes and store, the publish path, their specs and tests.

**Must not touch.** The auto-merge policy (SG-3 and SG-4 hold it).

**Proved by.** Tests for publish then read-back, newest-per-branch, and a refused write from a read-only caller. `npm test`, `specguard check`.

**Stops for a person.** Whether a run on a command node counts as certified. Defense Command plan 13 I3 waits on this package.

**Released** by adding the label `change-request`. Until then the foreman leaves this issue alone.

Ledger: `roadmap/work-packages.md`. Proof is the product repository's own gates, run locally or in the agent that made the change; hosted CI is not used.
