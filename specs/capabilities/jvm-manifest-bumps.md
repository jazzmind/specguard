---
id: jvm-manifest-bumps
kind: capability
title: JVM Manifest Version Bumps
parent: system
value: The auto-merge gate can tell a patch bump from a minor or major one in Maven and Gradle files, so a Java dependency fix that provably keeps every proof merges the way an npm patch does, and anything the parser cannot read stays with a person.
status: draft
sources:
  - "src/core/jvm-manifest-bump.ts"
tests:
  - "tests/core/jvm-manifest-bump.test.ts"
  - "tests/core/jvm-manifest-bump-review.test.ts"
  - "tests/helpers/timing.ts"
  - "tests/fixtures/jvm-manifest-bump/**"
docs: []
history:
  - 2026-12-01-brief-for-request-7-sg-3-the-auto-merge
  - 2026-12-02-brief-for-request-45-follow-ups-from-sg-3
  - 2026-12-02-brief-for-request-45-harden-the-jvm-mani
  - 2026-12-02-brief-for-request-59-jvm-manifest-parser-timing-tests
  - 2026-12-02-brief-for-request-59-jvm-manifest-parser
---

# JVM Manifest Version Bumps

## Problem & Value
`remediate` already fixes Maven and Gradle advisories by editing `pom.xml` and `build.gradle(.kts)` (see `editPom` and `editGradle` in `src/core/ecosystems/native.ts`). But the auto-merge gate's manifest list has no JVM files, so the gate refuses every Java fix as "touches files other than manifests and lockfiles". The gate also gets its `bump` from the advisory candidate, never from the diff itself. A JVM manifest can hold its version in a property, a range, or an imported BOM, so the candidate's numbers alone do not show what the edit really changed.

This capability is a pure parser. Given the before and after text of one JVM manifest, it reports every dependency whose version changed and classifies each change as patch, minor or major. When it cannot be sure, it refuses and gives a reason. The gate (owned by `security-and-remediation`, claim `auto-merge-policy`) counts these four files as manifests only when it has their text, and it combines the parser's result with the candidate's bump. When the two disagree, the worse one wins, and a refusal counts as an unknown bump, which is never auto-merged.

The parser is the one place where text from a pull request meets a regular expression, so it must stay linear on hostile input, must never copy an unbounded piece of that text into a refusal (the gate posts every refusal to the pull request), and must never mistake a comment for a live declaration. The review of request #7 found one gap of each kind; this version closes them.
The parser runs inside the gate on every dependency fix, so it must stay linear on hostile input up to its size bound. The tests that prove this must hold on a busy machine as well as an idle one: they judge the parser's growth with input size, not a fixed wall-clock figure that machine load can break.

## Users & Journeys
- A maintainer of a Maven service runs `specguard remediate --pr --auto-merge`. A Log4j patch bump held in `<log4j.version>` is classified as a patch, and the pull request is armed for auto-merge when every other condition holds.
- A maintainer of a Gradle Kotlin project sees a minor bump in `build.gradle.kts` and its matching `gradle.lockfile` line both classified as minor at 1.x, so the change is eligible.
- A fix that pins a transitive dependency by adding a new `dependencyManagement` entry is reported as a new dependency, not a bump. The gate lists the reason and a person merges it.
- A `pom.xml` that imports a Spring Boot BOM, or a Gradle file that uses `1.+` or `[1.0,2.0)`, is refused with a reason that names the construct. A person decides whether the parser should be widened.
- A contributor opens a pull request whose only Gradle change is on a commented-out line (`// implementation "g:a:1.0.0"` becomes `// implementation "g:a:1.0.1"`). The parser sees no live version change, refuses, and the gate leaves the pull request with a person.
- Someone pushes a `build.gradle` made of a hundred thousand `"a:b:${` fragments with no closing brace, or a `gradle.lockfile` with one unreadable line of half a megabyte. The gate step still returns promptly, and the refusal it posts quotes only the first hundred-odd characters of the offending text.
- A maintainer runs `npm test` while a build or a container runs beside it. The parser timing tests pass, because they compare the parser against itself at two input sizes rather than against the clock. When a change makes the parser rescan its input, the same tests fail on any machine.

## Requirements
- [ ] `classifyJvmManifest(file, before, after)` accepts a file whose base name is `pom.xml`, `build.gradle`, `build.gradle.kts` or `gradle.lockfile` (any directory, either slash style) and returns `{ changes, refusals }`, where each change is `{ package: "group:artifact", from, to, bump }` and each refusal is `{ package?, reason }`. Any other file name returns one refusal naming the file. The function never throws, never reads the disk and never runs a command <!-- claim: jvm-entry-contract -->
- [ ] Versions are compared as Maven-style numbers. The first three numeric parts are major, minor and incremental, and a missing part counts as 0 (`31.1-jre` is 31.1.0). A different major is `major`, a different minor with the same major is `minor`, a different incremental alone is `patch`. A change to the qualifier (`-jre`, `.Final`, `.RELEASE`, `-SNAPSHOT`, `-M1`, `-rc1`), a SNAPSHOT on either side, a downgrade or text that is not a version gives a refusal, not a bump <!-- claim: jvm-version-compare -->
- [ ] In `pom.xml` a literal `<version>` change on a `<dependency>` or `<plugin>` with a `<groupId>` and `<artifactId>`, in `<dependencies>` or `<dependencyManagement>`, is classified from its old and new values. Fixture diffs for patch (`2.17.1` → `2.17.2`), minor (`2.17.2` → `2.18.0`) and major (`2.24.0` → `3.0.0`) give exactly `patch`, `minor` and `major` <!-- claim: pom-literal-bump -->
- [ ] In `pom.xml` a dependency whose version is `${name}` takes its old and new values from `<properties>` in the same file, and a changed property is reported once for every dependency that uses it. A property that is undefined in the file (inherited from a parent POM or passed on the command line) gives a refusal naming the property <!-- claim: pom-property-bump -->
- [ ] In `build.gradle` and `build.gradle.kts` a version in string notation (`'g:a:v'`, `"g:a:v"`, `("g:a:v")`) in any configuration is classified from its old and new values. A version written as `$name` or `${name}` resolves from `ext`, `def`, `val` or `extra` defined in the same file. A version or property the file does not define (for example one in `gradle.properties` or a version catalog) gives a refusal naming it <!-- claim: gradle-build-bump -->
- [ ] In `gradle.lockfile` each `group:artifact:version=configurations` line is matched by `group:artifact` before and after and classified from its two versions. Comment lines and the `empty=` line are ignored <!-- claim: gradle-lockfile-bump -->
- [ ] A dependency present after and not before (including a new `dependencyManagement` pin for a transitive dependency, or a new lockfile line), or present before and not after, is never a bump: it gives a refusal saying the dependency was added or removed <!-- claim: new-dependency-never-bump -->
- [ ] Version ranges and dynamic versions (`[1.0,2.0)`, `(,1.5]`, `1.+`, `+`, `latest.release`, `latest.integration`, and `strictly`, `require`, `prefer` or `rejectAll` blocks) on either side give a refusal that names the range, whether or not the range changed <!-- claim: refuse-ranges -->
- [ ] BOM and platform imports give a refusal that names them: in `pom.xml` a `dependencyManagement` entry with `<scope>import</scope>` whose text changed, and in Gradle a `platform(...)` or `enforcedPlatform(...)` whose text changed. The parser never guesses what versions a BOM or platform changes <!-- claim: refuse-bom-imports -->
- [ ] A file whose text changed but in which the parser finds no dependency version change it can read (for example map notation `group: 'g', name: 'a', version: 'v'`, a variable assigned in another file, or malformed XML) gives one refusal saying no version change was recognised, so an unread edit is never taken as safe <!-- claim: refuse-unrecognised-edit -->
- [ ] `worstJvmBump(results)` folds the results for several files into one bump. Any refusal makes it `unknown`, otherwise the largest of the changes wins (major over minor over patch). No changes and no refusals also gives `unknown`. It returns every refusal reason so the gate can list them <!-- claim: worst-bump-fold -->
- [ ] The auto-merge gate counts `pom.xml`, `build.gradle`, `build.gradle.kts` and `gradle.lockfile` as manifests. When the gate is given each changed JVM manifest's before and after text, it uses the worse of the candidate's bump and `worstJvmBump`, and it lists each refusal as a failed rule. A changed JVM manifest without its text is refused with a reason. The gate's other inputs and rules behave exactly as before, which the existing auto-merge tests prove unchanged <!-- claim: gate-reads-jvm-manifests -->
- [ ] An auto-merge decision built from the fixture diffs is eligible for the patch and property-held patch fixtures (all other conditions clean), eligible for the 1.x minor fixture, and not eligible for the major, new-dependency, range and BOM fixtures, each with a failed rule naming why <!-- claim: gate-fixture-decisions -->
- [ ] A `${name}` variable reference in a Gradle string-notation version never spans a line: the version pattern and the variable resolver both stop at the end of the line, so an unterminated `${` is an unreadable version on that line alone, never a scan to the end of the file. A `build.gradle` of `"a:b:${\n` repeated to just under the 1 MB bound (for example 120,000 times), and the same text with `/*` or `//` repeated to the bound, each return a refusal, with running time growing no faster than linearly by the same ratio test as the existing hostile-input timings <!-- claim: gradle-brace-line-bounded -->
- [ ] A refusal that quotes manifest text (an unreadable `gradle.lockfile` line, a Gradle version or range the parser cannot read, a platform or BOM import, an undefined property or variable name) quotes at most 120 characters of it, followed by `…` and the number of characters left out; the rest of the reason is unchanged. A lockfile whose only change is one unreadable line of 100,000 characters gives one refusal whose reason starts with the first 120 characters of that line and is shorter than 300 characters, and the same bound holds for a 3,900-character unreadable Gradle version and a 3,900-character `platform(...)` argument <!-- claim: refusal-quote-capped -->
- [ ] In `build.gradle` and `build.gradle.kts` text inside a `//` line comment or a `/* … */` block comment is never read as a dependency, variable assignment, platform import or constraint. A `//` or `/*` inside a quoted string (such as a repository URL) is not a comment. Blanking keeps every newline so line numbers do not move. A diff whose only change is on a comment line, in either file kind and for both comment styles, returns no change and a refusal that no version change was recognised, so `worstJvmBump` is `unknown`; a live patch bump on an unchanged file that also carries a commented-out copy of the same coordinate is still `patch`; a commented-out `ext.v = '1.0.0'` does not define `v` <!-- claim: gradle-comments-ignored -->
- [ ] Edit accounting still runs on the raw text, not the comment-blanked text, so a comment-line change that arrives together with a live bump is refused as an edit besides version changes, and the gate leaves it with a person. This is deliberate: hiding lines from accounting on the strength of comment detection would let a `/*` planted in a string hide a later edit <!-- claim: comment-edits-still-accounted -->
- [ ] On every hostile or oversized input shape the tests exercise (chained property expansion past the cap, tens of thousands of `platform()` calls, unterminated comments, CDATA, processing instructions, DOCTYPE and tag names, `require`, `prefer` and `strictly` blocks padded to just under the 1 000 000-character bound, and the over-long Gradle line), the parser's running time grows no faster than linearly with input size. Each timed test measures, in the same test and with a monotonic clock, the full-size input and an input of the same shape one tenth the size, and requires the full-size time to be under 20 times the smaller time, the smaller floored at 5 ms so timer noise cannot fail it. Where that ratio is not stable for a shape, the test may instead assert an absolute ceiling of at most 10 000 ms, and says in a comment why the ratio was not used. No timed test in this capability asserts a fixed budget of 1 000 ms, and a parser that rescans its input once per character fails every timed test <!-- claim: linear-time-on-bounded-input -->

## Out of Scope
- Supplying before and after manifest text from `src/pipelines/remediate/**` to the gate. Until a follow-up wires it in, a JVM fix is refused with "manifest text not supplied", which is no change from today, where these files are refused as non-manifests.
- Teaching `editGradle` in `src/core/ecosystems/native.ts` to leave commented-out coordinates alone. Today it rewrites every matching coordinate, so once wiring lands a fix to a file with a commented duplicate will be refused by `comment-edits-still-accounted` and go to a person. Whether to change the editor is for the wiring follow-up.
- Comment handling in `pom.xml` beyond what the XML reader already skips, Groovy triple-quoted or slashy strings, `$/ /$` strings, and shebang lines.
- A per-line length cap for `gradle.lockfile`, a cap on the total size of the gate's failed-rule list, or any change to how `remediate` writes the report and pull request body.
- Versions held in `gradle.properties`, `gradle/libs.versions.toml` version catalogs, `buildSrc`, convention plugins, settings files or a parent POM. All of these are refused.
- Expanding a BOM or platform to compare the versions it manages, and solving version ranges.
- Gradle map notation, `dependencies { constraints { } }`, and Kotlin `extra[...]` lookups beyond a plain same-file assignment.
- Multi-module reactor builds where a child module's version comes from a parent `pom.xml` in the same change.
- Changing the gate's other inputs or rules (SG-4 follows in the same file), the `MANIFESTS` entries for other ecosystems, or the `editPom`/`editGradle` fix logic.
- Any change to `src/core/jvm-manifest-bump.ts` or other product code. If a timed test still fails under the ratio on an idle machine, that is a real regression and stops for a person rather than being hidden by a looser ceiling.
- The same fixed-budget pattern in `tests/core/redact.test.ts` (capability `requirement-history`, 1 500 ms) and `tests/client/client.test.ts` (capability `team-server`, 2 000 ms). Those are a later request if wanted.
- Spawned-process hook latency tests under `tests/hooks/` and `tests/e2e/`; those belong to the hook-latency part of request #56.
- Vitest `retry` on these tests. Retrying a flaky budget hides the flake instead of removing it.
