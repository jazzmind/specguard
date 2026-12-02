---
id: 2026-12-02-brief-for-request-45-harden-the-jvm-mani
date: 2026-12-02
kind: prompt
author: "Wes Sonnenreich"
source: manual
title: "Brief for request #45: Harden the JVM manifest bump parser: line-bounded Gradle variables, capped refusal text, and comments that are never read as live dependencies"
affects:
  - jvm-manifest-bumps
---
# Brief for request #45: Harden the JVM manifest bump parser: line-bounded Gradle variables, capped refusal text, and comments that are never read as live dependencies

## Prompt

Follow-ups from SG-3: Maven and Gradle files in the auto-merge manifest list, with a version-bump parser (#7)

Findings from the review of jazzmind/specguard#7 for request #7 that do not block it:

- **low** Gradle DEP regex can scan to end of file per unterminated ${ (possible quadratic time on a hostile manifest) (security-reviewer): In src/core/jvm-manifest-bump.ts:373 the version alternative `\$\{[^}]*\}` is not line-bounded: `[^}]*` crosses newlines, so a file with many `"g:a:${` fragments and no `}` anywhere makes each match attempt scan to the end of the 1 MB bound. The 4000-char line cap does not help because the scan spans lines. The other long-scan classes (PLATFORM, CONSTRAINT `[^'"]*`) stop at the next quote so they stay linear, and the existing timing tests at tests/core/jvm-manifest-bump.test.ts:229-261 do not cover the unterminated-brace case. Impact is a slow or stalled gate step on a hostile repo manifest; the result is still a refusal, so this cannot widen what merges. Not verified by execution: my probe could not be written. Suggested follow-up: use `[^}\n]*` (and the same in the resolver at line 424) and add a timing test with `("a:b:${\n").repeat(140000)`.
- **low** Refusal reasons echo unbounded manifest text into the gate's failed-rule list that is posted to the pull request (security-reviewer): Several refusals interpolate raw manifest content without a length cap: an unreadable gradle.lockfile line (src/core/jvm-manifest-bump.ts:503), an unreadable Gradle version (line 447) and a platform key (line 457). A single line can be up to 1 MB in a lockfile (no per-line cap there), and the gate copies every reason into `failed`, which remediate writes into the report and pull request body. This is code metadata already visible in the diff, so there is no data-class issue, and the path is dormant until the remediate wiring follow-up supplies jvmManifests. Suggested follow-up: truncate interpolated manifest text in reasons to a short prefix so a hostile manifest cannot make the PR body post fail or flood the audit trail.
- **low** Gradle comments are read as live dependency declarations (qa-verifier): readGradle in src/core/jvm-manifest-bump.ts runs the DEP, ASSIGN, PLATFORM and CONSTRAINT regexes over the raw file text without stripping `//` or `/* */` comments. A build.gradle whose only change is on a commented-out line, e.g. `// implementation "g:a:1.0.0"` becoming `// implementation "g:a:1.0.1"` while the live line stays at 1.0.0, returns `{changes:[{package:'g:a',from:'1.0.0',to:'1.0.1',bump:'patch'}], refusals:[]}` (verified for both build.gradle and build.gradle.kts). The gate would then accept that diff as a patch bump of g:a even though the resolved dependency did not move. The build itself is unchanged so this is not a merge of unsafe code, and in the current wiring the after-text comes from remediate's own editGradle, so it is not reachable from a pull request today. Suggested follow-up: blank comments in readGradle the same way platform() calls are blanked, or add a refusal when a recognised coordinate sits on a comment line.
