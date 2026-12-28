# Changelog

## Unreleased

### Fixed

- The PostToolUse status hook that `init`/`--update-hooks` writes into `.claude/settings.json` now carries `timeout: 10` (seconds), so a cold `npx` start can no longer block an edit for over a minute. `--update-hooks` sets it on an existing hook as well.
- The test suite no longer depends on the environment it runs in: a setup file clears `CI`, `GITHUB_*` and `SPECGUARD_RUNNER`, the hook-latency check allows the larger of 3x the baseline and the baseline plus 75 ms (a quiet CI runner starts bare node in about 20 ms), and the remediate unit tests create their bare remotes on `main`. These caused the failed `v0.7.4` release run on 2026-12-28; `v0.7.5` failed too, because the plugin manifests under `plugins/specguard/` still carried the old version, so 0.7.6 is the first release of these fixes.

### Changed

- `spec draft` on large repositories (SG-5): files over 12,000 characters are split by piece, not cut; clustering runs in levels above `granularity.levelThreshold`; progress is saved per step. The summary cache moved to format v2 and the summary prompt version changed, so existing caches are re-summarised once on the first run after upgrading.
- `spec draft` bounds what one file sends: a line longer than the cap is cut by character count, at most `granularity.maxPiecesPerFile` (40) pieces of a file are summarised, and a file over `granularity.maxFileBytes` (1,000,000 bytes, checked before the file is read; at most 5,000,000), and both limits have hard ceilings or one that looks binary is skipped and logged.
- Saved draft progress now also depends on the draft settings (target, level threshold, file limits, model), and an edited capability map clears the list of specs already written.
