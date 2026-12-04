import { describe, expect, it } from 'vitest';

import { classifyJvmManifest, worstJvmBump } from '../../src/core/jvm-manifest-bump.js';
import { lockFor } from '../helpers/jvm-lock.js';
import { expectLinearGrowth } from '../helpers/timing.js';

const GRADLE_FILES = ['build.gradle', 'build.gradle.kts'];
const reasons = (r: { refusals: { reason: string }[] }): string => r.refusals.map((x) => x.reason).join(' | ');
const ref = (n: string): string => '${' + n + '}';

// Judges growth by ratio against a one-tenth input of the same shape, not by the clock.
function timed(file: string, before: string, unit: string, count: number) {
  const full = unit.repeat(count);
  expect(full.length).toBeLessThanOrEqual(1_000_000);
  return expectLinearGrowth(`${file} ${unit.slice(0, 12)}`, {
    full: () => classifyJvmManifest(file, before, full),
    small: () => classifyJvmManifest(file, before, unit.repeat(count / 10)),
  }).result;
}

describe('hardening: line-bounded Gradle variables', () => {
  // [claims: capabilities/jvm-manifest-bumps#gradle-brace-line-bounded]
  it('returns quickly on unterminated ${ fragments, with and without comment openers', () => {
    for (const file of GRADLE_FILES) {
      const r = timed(file, 'x', '"a:b:${\n', 120_000);
      expect(r.refusals.length, file).toBeGreaterThan(0);
      expect(worstJvmBump([r]).bump).toBe('unknown');
      expect(timed(file, 'x', '/*', 490_000).refusals.length, file).toBeGreaterThan(0);
      expect(timed(file, 'x', '//', 490_000).refusals.length, file).toBeGreaterThan(0);
      expect(timed(file, 'x', '"a:b:${/*\n', 95_000).refusals.length, file).toBeGreaterThan(0);
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-brace-line-bounded]
  it('treats an unterminated ${ as unreadable on its own line only', () => {
    const g = (v: string): string => `dependencies {\n  implementation "x:y:${'${'}"\n  implementation "g:a:${v}"\n}\n`;
    const r = classifyJvmManifest('build.gradle', g('1.0.0'), g('1.0.1'));
    expect(reasons(r)).toMatch(/string template/);
    expect(worstJvmBump([r]).bump).toBe('unknown');
    // a brace closed on a later line is not a variable reference
    const spans = (v: string): string => `implementation "g:a:${'${'}\nfoo}"\nimplementation "h:b:${v}"\n`;
    expect(classifyJvmManifest('build.gradle', spans('1.0.0'), spans('1.0.1')).changes.map((c) => c.package)).not.toContain('g:a');
  });
});

describe('hardening: capped refusal text', () => {
  const LIMIT = 120;

  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('quotes at most 120 characters of an unreadable gradle.lockfile line', () => {
    const line = 'q'.repeat(100_000);
    const before = 'g:a:1.0.0=compileClasspath\n';
    const r = classifyJvmManifest('gradle.lockfile', before, `${before}${line}\n`);
    expect(r.refusals).toHaveLength(1);
    const reason = r.refusals[0]!.reason;
    expect(reason).toContain(line.slice(0, LIMIT));
    expect(reason).not.toContain(line.slice(0, LIMIT + 1));
    expect(reason).toContain('…');
    expect(reason).toContain(String(100_000 - LIMIT));
    expect(reason.length).toBeLessThan(300);
  });

  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('quotes at most 120 characters of an unreadable Gradle version', () => {
    const bad = `1 ${'v'.repeat(3_898)}`;
    for (const file of GRADLE_FILES) {
      const r = classifyJvmManifest(file, 'x', `implementation "g:a:${bad}"\n`);
      const reason = reasons(r);
      expect(reason, file).toContain(bad.slice(0, LIMIT));
      expect(reason, file).not.toContain(bad.slice(0, LIMIT + 1));
      expect(reason.length, file).toBeLessThan(500);
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('quotes at most 120 characters of a platform() argument and of an undefined variable name', () => {
    const arg = 'p'.repeat(3_900);
    for (const file of GRADLE_FILES) {
      const r = classifyJvmManifest(file, "implementation platform('o')\n", `implementation platform('${arg}')\n`);
      const reason = reasons(r);
      expect(reason, file).toContain(arg.slice(0, LIMIT));
      expect(reason, file).not.toContain(arg.slice(0, LIMIT + 1));
      expect(reason.length, file).toBeLessThan(600);
    }
    const name = 'n'.repeat(3_000);
    const v = classifyJvmManifest('build.gradle', 'x', `implementation "g:a:${ref(name)}"\n`);
    expect(reasons(v)).toContain('a version from a variable is not compared');
    expect(reasons(v)).not.toContain(name.slice(0, LIMIT + 1));
    expect(reasons(v).length).toBeLessThan(600);
  });

  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('quotes at most 120 characters of an undefined pom property name and leaves short text whole', () => {
    const name = 'n'.repeat(900);
    const pom = `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>${ref(name)}</version></dependency></dependencies></project>`;
    const reason = reasons(classifyJvmManifest('pom.xml', pom, pom.replace('<project>', '<project> ')));
    expect(reason).toContain(name.slice(0, LIMIT));
    expect(reason).not.toContain(name.slice(0, LIMIT + 1));
    const short = classifyJvmManifest('build.gradle', 'x', 'implementation "g:a:$missing"\n');
    expect(reasons(short)).toContain('a version from a variable is not compared');
  });
});

describe('hardening: comments are never live dependencies', () => {
  const dep = (v: string, lead = ''): string => `dependencies {\n  ${lead}implementation "g:a:${v}"\n}\n`;

  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('refuses a diff whose only change is on a // comment line', () => {
    for (const file of GRADLE_FILES) {
      const r = classifyJvmManifest(file, dep('1.0.0', '// '), dep('1.0.1', '// '));
      expect(r.changes, file).toEqual([]);
      expect(reasons(r), file).toMatch(/no dependency version change was recognised/);
      expect(worstJvmBump([r]).bump, file).toBe('unknown');
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('refuses a diff whose only change is inside a /* */ block comment', () => {
    for (const file of GRADLE_FILES) {
      const block = (v: string): string => `/*\nimplementation "g:a:${v}"\n*/\ndependencies {\n}\n`;
      const r = classifyJvmManifest(file, block('1.0.0'), block('1.0.1'));
      expect(r.changes, file).toEqual([]);
      expect(reasons(r), file).toMatch(/no dependency version change was recognised/);
      const same = (v: string): string => `/* implementation "g:a:${v}" */\n`;
      expect(worstJvmBump([classifyJvmManifest(file, same('1.0.0'), same('1.0.1'))]).bump, file).toBe('unknown');
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('never reads a commented platform or constraint', () => {
    const p = (a: string): string => `// implementation platform("g:bom:${a}")\n// strictly("1.0")\nimplementation "g:a:1.0.0"\n`;
    const r = classifyJvmManifest('build.gradle', p('1.0.0'), p('1.0.1'));
    expect(r.changes).toEqual([]);
    expect(reasons(r)).toMatch(/no dependency version change was recognised/);
    expect(reasons(r)).not.toMatch(/platform|strictly/);
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('classifies a live bump on a file that also carries an unchanged commented-out copy', () => {
    for (const file of GRADLE_FILES) {
      const g = (v: string): string => `// implementation "g:a:1.0.0"\n/* implementation "g:a:1.0.0" */\ndependencies {\n  implementation "g:a:${v}"\n}\n`;
      const r = classifyJvmManifest(file, g('1.0.0'), g('1.0.1'), lockFor(g('1.0.0'), g('1.0.1')));
      expect(r.refusals, file).toEqual([]);
      expect(r.changes, file).toEqual([{ package: 'g:a', from: '1.0.0', to: '1.0.1', bump: 'patch' }]);
      expect(worstJvmBump([r]).bump, file).toBe('patch');
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('does not let a commented-out assignment define a variable', () => {
    const g = (v: string): string => `// ext.v = '${v}'\ndependencies {\n  implementation "g:a:$v"\n}\n`;
    const r = classifyJvmManifest('build.gradle', g('1.0.0'), g('1.0.1'));
    expect(reasons(r)).toMatch(/version from a variable is not compared/);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('does not treat // or /* inside a quoted string as a comment, and keeps line numbers', () => {
    for (const file of GRADLE_FILES) {
      const g = (v: string): string =>
        `repositories {\n  maven { url "https://repo.example/a//b/*c" }\n}\ndependencies {\n  implementation "g:a:${v}"\n}\n`;
      const r = classifyJvmManifest(file, g('1.0.0'), g('1.0.1'), lockFor(g('1.0.0'), g('1.0.1')));
      expect(r.refusals, file).toEqual([]);
      expect(r.changes, file).toHaveLength(1);
    }
    // a bump after a multi-line block comment closes is still live
    const m = (v: string): string => `/* a\n b */\n implementation "g:a:${v}"\n`;
    expect(classifyJvmManifest('build.gradle', m('1.0.0'), m('1.0.1'), lockFor(m('1.0.0'), m('1.0.1'))).changes).toHaveLength(1);
  });

  // [claims: capabilities/jvm-manifest-bumps#comment-edits-still-accounted]
  it('refuses a comment-line change that arrives together with a live bump', () => {
    for (const file of GRADLE_FILES) {
      const g = (live: string, commented: string): string => `// implementation "g:a:${commented}"\ndependencies {\n  implementation "g:a:${live}"\n}\n`;
      const r = classifyJvmManifest(file, g('1.0.0', '0.9.0'), g('1.0.1', '0.9.1'));
      expect(reasons(r), file).toMatch(/not a recognised version bump|besides version changes|not a bare dependency/);
      expect(worstJvmBump([r]).bump, file).toBe('unknown');
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#comment-edits-still-accounted]
  it('refuses a change hidden behind a /* planted inside a string', () => {
    const g = (v: string, hidden: string): string => `x = "/*"\ndependencies {\n  implementation "g:a:${v}"\n}\n  ${hidden}\n*/\n`;
    const r = classifyJvmManifest('build.gradle', g('1.0.0', 'evil()'), g('1.0.1', 'worse()'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
});
