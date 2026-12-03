# Changelog

## Unreleased

### Changed

- `spec draft` on large repositories (SG-5): files over 12,000 characters are split by piece, not cut; clustering runs in levels above `granularity.levelThreshold`; progress is saved per step. The summary cache moved to format v2 and the summary prompt version changed, so existing caches are re-summarised once on the first run after upgrading.
- `spec draft` bounds what one file sends: a line longer than the cap is cut by character count, at most `granularity.maxPiecesPerFile` (40) pieces of a file are summarised, and a file over `granularity.maxFileBytes` (1,000,000 bytes, checked before the file is read; at most 5,000,000), and both limits have hard ceilings or one that looks binary is skipped and logged.
- Saved draft progress now also depends on the draft settings (target, level threshold, file limits, model), and an edited capability map clears the list of specs already written.
