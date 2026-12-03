---
id: spec-draft-at-scale
kind: component
title: Spec Draft at Scale
parent: spec-authoring
value: Maintainers of large repositories get a complete, resumable first draft of capability specs whose size follows the codebase, at a cost they can see.
status: draft
sources:
  - "src/pipelines/spec-draft.ts"
  - "src/pipelines/spec-synth.ts"
  - "src/core/spec-map.ts"
  - "src/core/source-pieces.ts"
  - "src/core/spec-draft-progress.ts"
tests:
  - "tests/pipelines/spec-draft.test.ts"
  - "tests/pipelines/spec-draft-resume.test.ts"
  - "tests/core/source-pieces.test.ts"
  - "tests/benchmarks/spec-draft/*.test.ts"
docs:
  - "docs/guide/reference/spec-authoring.md"
  - "docs/guide/existing-code.md"
history:
  - 2026-12-02-sg-5-spec-draft-on-large-repositories
  - 2026-12-02-brief-for-request-8-sg-5-spec-draft-on-l
  - 2026-12-03-bound-what-a-file-sends-and-resume-keys
---

# Spec Draft at Scale

## Problem & Value
`spec draft` was built for repositories of a few hundred files. On a large one it fails in three ways. A file longer than 12,000 characters is cut short before the fast model sees it, so the summary, and every requirement drawn from it, misses whatever lives past the cut. The clustering step asks for 8 to 15 capabilities whatever the size of the repository, so a 3,000-file system is forced into the same number of specs as a 300-file one and each spec becomes a vague umbrella. And a run that stops part way, because of a rate limit, a lost connection or a host agent that has not answered, starts again from the beginning and pays for the summaries and clustering a second time.

Small repositories are not left exactly as they were. The summary cache moved to format v2 and the summary prompt version was bumped, so a repository drafted before is summarised once more; a file over 12,000 characters is now split by piece instead of cut; and a summary is held to 240 characters. What stays the same is the clustering path and target below the level threshold.

This component makes the draft complete, proportionate and resumable. Every file is summarised in full, by top-level symbol where the language is understood and by fixed chunk otherwise. Clustering runs in levels when the repository is large, so the number of capabilities grows with it and stays under the configured maximum. Progress is recorded step by step, so a re-run repeats nothing already done. A benchmark on a generated fixture repository reports the share of endpoints that a claim covers and the model calls and cost the draft needed, so the maintainers can see whether a change to the prompts or the splitting made the draft better or only more expensive.

## Users & Journeys
- A maintainer runs `specguard spec draft` on a 2,500-file repository and gets a capability map whose size fits the system, with every file owned.
- A maintainer whose run hit a rate limit after 1,800 summaries re-runs the same command and watches it continue from the clustering step without paying for the summaries again.
- A coding agent acting as the host model answers the summary batches over several turns; each turn resumes where the last ended.
- A SpecGuard developer changes the summary prompt and runs the benchmark to see whether endpoint coverage and cost moved.
- A reviewer reads the cost line at the end of a draft run before approving a second run with a stronger model.

## Requirements
- [ ] A source file longer than the per-file cap is split into pieces before summarising: in TypeScript, JavaScript, Python, Java, Kotlin and Go the pieces are top-level declarations (functions, classes, exported constants, route registrations) found by a line-based scanner that calls no model, and in any other language the pieces are fixed-size chunks that end on a line boundary; no piece is cut at a place other than a line boundary, except a line longer than the cap, which is cut by character count, and the words `(truncated)` never appear in a prompt <!-- claim: pieces-not-cuts -->
- [ ] A file's summary is composed from its piece summaries in one further fast-model call when it has more than one piece, and the composed summary is at most 240 characters like a single-file summary <!-- claim: composed-file-summary -->
- [ ] Piece summaries are cached by piece content hash together with the prompt version and model, so when one function in a large file changes only that piece is summarised again and the rest come from the cache <!-- claim: piece-cache -->
- [ ] When a capability spec is synthesised, a file that exceeds the per-file cap is shown to the model as an outline of its top-level symbols with their signatures and piece summaries rather than its first 12,000 characters, and the key-file budget counts the outline's length <!-- claim: key-file-outline -->
- [ ] The capability target scales with the repository: below the configured level threshold (default 400 source files) the existing 8-to-15 rule applies, above it the lower bound is the file count divided by 60 and the upper bound the file count divided by 30, both rounded up and both capped by `granularity.maxCapabilities`; an explicit `granularity.target` is always used as given <!-- claim: target-grows-with-repository -->
- [ ] Above the level threshold clustering runs in two levels: the inventory is grouped into areas by top directory and each area is clustered into capabilities with the frontier model, then one merge call combines the area results into the final map; below the threshold the single-call clustering is unchanged and the test fixture proves which path ran by counting `cluster` calls <!-- claim: levelled-clustering -->
- [ ] A levelled map passes the same checks as a single-level map: every source file is owned by at least one capability, ids are unique kebab-case, globs match real files, and the `--guidance` text and the count retry are applied to the merge call <!-- claim: levelled-map-checks -->
- [ ] A draft run records progress in `.specguard/cache/spec-draft-progress.json` after each finished step (inventory hash, summaries done, map written, each capability and component spec written, system spec written), writing the file at the end of every step and not only at the end of the run <!-- claim: progress-written-per-step -->
- [ ] A re-run of the same command on an unchanged inventory repeats no finished step: it makes no `summarize` call for files already summarised, no `cluster` call when the map was written for the same inventory hash, and no `spec-draft` call for a spec already written, and the test proves this by counting model calls across an interrupted run and its resumption <!-- claim: resume-repeats-nothing -->
- [ ] Progress is discarded when the inventory hash changes or when `--restart` is given, and `--force` still overwrites existing spec files while reusing cached summaries <!-- claim: progress-invalidation -->
- [ ] Each run ends with one line giving the number of model calls by pipeline name and the cost taken from the usage ledger, and the same figures are in the pipeline result's messages so the MCP tool returns them too <!-- claim: run-cost-line -->
- [ ] What one file can send is bounded: no piece exceeds the per-file cap even when a line is longer than it (such a line is cut by character count), at most `granularity.maxPiecesPerFile` pieces (default 40) of a file are summarised, even when that is one piece, and the file's summary and the synthesis outline's header say how many parts were left out of how many, and a file larger than `granularity.maxFileBytes` bytes (default 1,000,000, measured from the file's size before it is read, here and when the inventory is hashed, so a huge file is never loaded) or with a NUL byte in its first 8 KB is not summarised or shown to the synthesis model and each such skip is logged as `[skip]` <!-- claim: file-send-limits -->
- [ ] The configurable file limits have hard ceilings, 5,000,000 bytes for `granularity.maxFileBytes` and 200 for `granularity.maxPiecesPerFile`; a higher configured value is lowered to the ceiling and the run logs a warning <!-- claim: limit-ceilings -->
- [ ] Levelled clustering bounds its calls: areas smaller than a minimum size (the level threshold divided by 40, at least 2) are folded into `(other)` areas of at most the threshold's worth of files, and the number of areas is capped at twice the upper capability target by merging the smallest, but never into an area of more than the level threshold of files: more areas are accepted instead <!-- claim: area-bounds -->
- [ ] Saved progress matches a run only when the inventory hash, the guidance and a hash of the settings that shape the draft (the capability target, `levelThreshold`, `maxCapabilities`, the file limits, the provider and the model) all match, so changing one of them starts the draft over <!-- claim: resume-settings -->
- [ ] Progress records a hash of the capability map; when the map differs from the one the specs written so far came from (it was edited before `--from-map`), the list of specs written is cleared so `--force` writes them all again <!-- claim: map-edit-invalidates -->
- [ ] A benchmark under `tests/benchmarks/spec-draft/` generates a fixture repository of at least 600 source files, including files longer than the per-file cap and HTTP route declarations the generator records as the expected endpoint list, with made-up names only and no real application named in the fixture, the benchmark or the spec tree <!-- claim: benchmark-fixture-generated -->
- [ ] The benchmark runs `spec draft` end to end against a scripted model stand-in, lists the fixture's endpoints with the existing endpoint extractor, counts an endpoint as mapped when a capability owning its file has a requirement naming its method and path, and writes a report with the mapped share, the capability count, model calls by pipeline and cost <!-- claim: benchmark-report -->
- [ ] The benchmark measures the plumbing (splitting, clustering calls, resume, ownership, cost accounting) against a scripted stand-in, not the quality of a draft a real model would write; the report goes to a temporary directory and is written to `tests/benchmarks/spec-draft/benchmark-report.json` only when `SPECGUARD_BENCHMARK_WRITE=1` <!-- claim: benchmark-plumbing-only -->
- [ ] The benchmark test asserts the report's shape and that the mapped share equals the known answer the stand-in was scripted to produce; it does not assert a pass mark, which a person sets separately <!-- claim: benchmark-no-pass-mark -->

## Scenarios
### Scenario 1: A large file is summarised whole
**Steps:**
1. A fixture file of 40,000 characters with six top-level functions is drafted.
2. The test inspects the prompts sent to the `summarize` pipeline.

**Expected Results:**
- Six piece prompts and one composition prompt are sent, none containing `(truncated)`.
- Changing one function and re-running sends one piece prompt and one composition prompt.

### Scenario 2: Interrupted run resumes
**Steps:**
1. The model stand-in fails on the 300th summary of a 600-file fixture.
2. The maintainer re-runs `specguard spec draft --yes`.

**Expected Results:**
- The first run leaves a progress file listing 299 summaries done.
- The second run makes 301 summary calls, one cluster pass and one synthesis call per capability, and writes every spec.

### Scenario 3: Capability count follows the repository
**Steps:**
1. A 120-file fixture and a 1,200-file fixture are drafted with the same config.

**Expected Results:**
- The small fixture asks for 8 to 15 capabilities in one cluster call.
- The large fixture asks each area for its capabilities, merges once, and the result has between 40 and `granularity.maxCapabilities` capabilities.

### Scenario 4: Benchmark reports
**Steps:**
1. A developer runs the benchmark test.

**Expected Results:**
- `benchmark-report.json` is written with mapped share, capability count, calls and cost.
- No path, title or id in the fixture refers to a real application.

## Security & Data Considerations
Source pieces go to the configured model through the shared LLM layer, which applies budget caps, redaction and replay; the secret-pattern warning applies to each piece as it does to a file today. The progress file and piece cache live under `.specguard/cache/` and hold hashes, summaries and file paths, never source text. The benchmark fixture is generated from templates with invented names and is written to a temporary directory, so no real repository is copied into the tree.

## Interfaces
- CLI: `specguard spec draft [--yes] [--from-map] [--force] [--restart] [--history <ids...>] [--guidance <text>]`.
- Config: `granularity.target`, `granularity.maxCapabilities`, `granularity.levelThreshold` (default 400), `granularity.maxFileBytes` (bytes, default 1,000,000, at most 5,000,000), `granularity.maxPiecesPerFile` (default 40, at most 200).
- Files: `.specguard/cache/summaries.json` (piece-aware), `.specguard/cache/spec-draft-progress.json`, `.specguard/spec-map.json`, `tests/benchmarks/spec-draft/benchmark-report.json` (written on request).
- Exit codes unchanged: 0 success, 2 validation failure, agent-work-pending when the host agent has not answered.

## Out of Scope
- A lock between two `spec draft` runs started at once in the same repository: they can overwrite each other's progress file. This is a known limit.
- A benchmark pass mark or a gate that fails on it (a person sets the mark after seeing the first report).
- Tree-sitter or other parser-based symbol extraction; the line-based scanner covers the six listed languages and chunks the rest.
- Levelled clustering in `spec consolidate`, and resuming `spec consolidate` or `reverse`.
- Three or more clustering levels, or re-balancing capabilities after the merge.
- Running the benchmark against a real repository, or in hosted CI.
- Changes to remediation, the gate or the team server.
