---
id: 2026-12-28-make-the-suite-environment-independent-p
date: 2026-12-28
kind: decision
author: "Wes Sonnenreich"
source: manual
title: "Make the suite environment-independent; PostToolUse hook timeout"
affects:
  - integration-surfaces
  - spec-first-changes
---
# Make the suite environment-independent; PostToolUse hook timeout

## Decision

Release run for v0.7.4 failed seven tests that passed locally because they read the runner's environment (CI/GITHUB_* variables made fixtures origin 'ci'), assumed git's default branch is main, and held the hook-latency multiple to 3x of a 20 ms baseline. Fixed in the tests (env-clearing setup file, bare remotes on main, latency allowance is the larger of 3x and baseline + 75 ms). Also ships the PostToolUse hook timeout of 10 s.
