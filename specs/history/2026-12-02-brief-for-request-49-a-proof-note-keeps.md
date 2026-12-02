---
id: 2026-12-02-brief-for-request-49-a-proof-note-keeps
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #49: A proof note keeps each row's origin when a local note and a CI note meet at one commit"
affects:
  - proof-store
---
# Brief for request #49: A proof note keeps each row's origin when a local note and a CI note meet at one commit

## Prompt

A proof note keeps each row's origin when a local note and a CI note meet at one commit

Split from #39 by the intake analyst.

Outcome: merging a proof note written by a local run (event `local`) with a note a real CI run later writes for the same commit can never turn the local rows into CI evidence. Today `mergeNotes` in `src/core/proof-note.ts` takes the note-level `ci` header from the newer note and unions rows from both, and `expandNote` derives every row's origin from `note.ci.event` alone. Since SG-2 made a plain `specguard ci run` outside Actions write to the local notes ref by default, a persistent self-hosted runner, a command node workspace, or a pushed notes ref can hold a local note that a later CI note merges over, and the rows CI did not re-run then expand as origin `ci`. This bears directly on the promise that a laptop cannot certify itself.

What it may touch: `src/core/proof-note.ts` only (owned by proof-store), its spec `specs/capabilities/proof-store.md`, and `tests/core/proof-note.test.ts`. Preferred shape: each row records the event of the note that produced it (or an explicit origin), `mergeNotes` carries that through, and `expandNote` stamps origin per row, falling back to the note header for old notes with no per-row value. The alternative, dropping local rows when the merge lands under a CI header, is acceptable if per-row origin proves too invasive, but say which was chosen in the spec and why in `specguard history add`. Do not change which origins count as certified in `src/core/proof-statement.ts`.

How it is proved: with `npm test` (vitest). Add a test that builds a local note and a CI note for one commit, merges them in both orders, and asserts that the rows CI did not re-run expand with origin `local` while the rows CI did run expand as `ci`, and that an old note without per-row origin still expands as before. Tag it `// [claims: capabilities/proof-store#<claim-id>]` against a new requirement in the proof-store spec. `specguard check` must report no new gaps.

Builds on: nothing. It can be built first and in parallel with part 2.
