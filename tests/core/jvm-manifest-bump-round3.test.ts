import { describe, expect, it } from 'vitest';

import { autoMergeDecision, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';
import { classifyJvmManifest, worstJvmBump } from '../../src/core/jvm-manifest-bump.js';

const LIMIT = 1_500;
const lens = (r: ReturnType<typeof classifyJvmManifest>): number[] => r.refusals.flatMap((x) => [x.reason.length, x.package?.length ?? 0]);
const live = 'dependencies {\n  implementation "g:a:1.0.0"\n}\n';

const base: AutoMergeInput = {
  configEnabled: true,
  flag: true,
  changeType: 'dependency',
  changedFiles: ['build.gradle'],
  candidate: { package: 'g:a', fromVersion: '1.0.0', toVersion: '1.0.1', bump: 'patch', advisoryIds: ['GHSA-1'], advisorySources: ['osv-scanner'] },
  findingGone: { scannedHead: 'abc123', remaining: [], scannedSources: ['osv-scanner'] },
  shippedHead: 'abc123',
  baseCommit: 'b'.repeat(40),
  startedFrom: 'b'.repeat(40),
  intentApproved: { claims: ['capabilities/a#one'], unapproved: [] },
  lockfiles: [],
  trustRung: 'minor',
  verdict: 'PRESERVED',
  verdictReasons: [],
  selectedTests: 3,
  layersNotReproven: [],
  risk: 'low',
  breaking: false,
};

describe('nested block comments are refused', () => {
  const kts = (v: string): string => `dependencies {\n  /* /* */ implementation("g:z:${v}") */\n}\n`;
  const ktsLive = (v: string): string => `dependencies {\n  implementation("g:a:1.0.0")\n  /* /* */ implementation("g:z:${v}") */\n}\n`;
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('kts nested comment alone is not a patch bump', () => {
    const r = classifyJvmManifest('build.gradle.kts', kts('1.0.0'), kts('1.0.1'));
    expect(r.changes).toEqual([]);
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('kts nested comment next to a live dependency is refused', () => {
    const r = classifyJvmManifest('build.gradle.kts', ktsLive('1.0.0'), ktsLive('1.0.1'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
    expect(r.refusals[0]!.reason).toMatch(/nested block comment/);
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('groovy nested /* is refused too', () => {
    const g = (v: string): string => `dependencies {\n  implementation "g:a:1.0.0"\n  /* a /* b */\n  implementation "g:a:${v}"\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle', g('1.0.0'), g('1.0.1'))]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('a plain block comment is still ignored', () => {
    const g = (v: string): string => `/* note */\ndependencies {\n  implementation "g:a:${v}"\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle', g('1.0.0'), g('1.0.1'))]).bump).toBe('patch');
  });
});

describe('refusal text is capped everywhere', () => {
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('an unterminated strictly(" followed by a huge multi-line body', () => {
    const body = 'strictly("' + ('x'.repeat(3000) + '\n').repeat(300) + '")\n';
    const r = classifyJvmManifest('build.gradle', live, live + body);
    expect(Math.max(...lens(r))).toBeLessThan(LIMIT);
  });
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('a long constraint on one line is quoted', () => {
    const r = classifyJvmManifest('build.gradle', live, live + `strictly("${'y'.repeat(3000)}")\n`);
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(Math.max(...lens(r))).toBeLessThan(LIMIT);
  });
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('a 500 KB group id in gradle.lockfile', () => {
    const r = classifyJvmManifest('gradle.lockfile', 'g:a:1.0.0=c\n', 'g:a:1.0.0=c\n' + 'A'.repeat(500_000) + ':b:1.0=c\n');
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(Math.max(...lens(r))).toBeLessThan(LIMIT);
    expect(worstJvmBump([r]).reasons.every((x) => x.length < LIMIT * 2)).toBe(true);
  });
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('a 500 KB groupId in pom.xml', () => {
    const pom = (d: string): string => `<project><dependencies>${d}</dependencies></project>`;
    const dep = `<dependency><groupId>${'G'.repeat(500_000)}</groupId><artifactId>a</artifactId><version>1.0</version></dependency>`;
    const r = classifyJvmManifest('pom.xml', pom(''), pom(dep));
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(Math.max(...lens(r))).toBeLessThan(LIMIT);
  });
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('a 3,900 character Gradle coordinate group', () => {
    const r = classifyJvmManifest('build.gradle', live, live + `  implementation "${'G'.repeat(3900)}:a:1.0"\n`);
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(Math.max(...lens(r))).toBeLessThan(LIMIT);
  });
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it('the gate failed text is bounded', () => {
    const lock = (d: string): string => 'g:a:1.0.0=c\n' + d;
    const jvmManifests = [{ file: 'gradle.lockfile', before: lock(''), after: lock('A'.repeat(500_000) + ':b:1.0=c\n') }];
    const d = autoMergeDecision({ ...base, changedFiles: ['gradle.lockfile'], jvmManifests });
    expect(d.eligible).toBe(false);
    expect(Math.max(...d.failed.map((x) => x.length))).toBeLessThan(LIMIT * 2);
  });
});

describe('string templates and triple quotes cannot hide a comment', () => {
  const file = (v: string): string => `dependencies {\n  implementation("g:a:1.0.0")\n}\nval s = "\${'"'}" // implementation("g:a:${v}")\n`;
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it.each(['build.gradle', 'build.gradle.kts'])('a quote inside a template is refused in %s', (name) => {
    const r = classifyJvmManifest(name, file('1.0.0'), file('1.0.1'));
    expect(r.changes).toEqual([]);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('a triple-quoted string is refused', () => {
    const t = (v: string): string => `def s = """x"""\ndependencies {\n  implementation "g:a:${v}"\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle', t('1.0.0'), t('1.0.1'))]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it('a plain "${version}" template still works', () => {
    const t = (v: string): string => `def version = "${v}"\ndependencies {\n  implementation "g:a:\${version}"\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle', t('1.0.0'), t('1.0.1'))]).bump).toBe('patch');
  });
});

describe('the gate caps long package names', () => {
  const pom = (d: string): string => `<project><dependencies>${d}</dependencies></project>`;
  const dep = (v: string): string => `<dependency><groupId>${'G'.repeat(500_000)}</groupId><artifactId>a</artifactId><version>${v}</version></dependency>`;
  // [claims: capabilities/jvm-manifest-bumps#refusal-quote-capped]
  it.each([['patch', '1.0.0', '1.0.1'], ['minor', '0.1.0', '0.2.0'], ['major', '1.0.0', '2.0.0'], ['added', '', '1.0.0']])('%s', (_k, from, to) => {
    const jvmManifests = [{ file: 'pom.xml', before: pom(from ? dep(from) : ''), after: pom(dep(to)) }];
    const r = classifyJvmManifest('pom.xml', jvmManifests[0]!.before, jvmManifests[0]!.after);
    expect(r.changes.every((c) => c.package.length < 200)).toBe(true);
    const d = autoMergeDecision({ ...base, changedFiles: ['pom.xml'], jvmManifests, denyPackages: ['G'.repeat(500_000) + ':a'] });
    expect(d.eligible).toBe(false);
    expect(Math.max(...d.failed.map((x) => x.length))).toBeLessThan(LIMIT * 2);
  });
});

describe('a string template spanning lines is refused', () => {
  const file = (v: string): string => `dependencies {\n  implementation("g:a:1.0.0")\n}\nval s = "\${\n'"'}" // implementation("g:a:${v}")\n`;
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it.each(['build.gradle', 'build.gradle.kts'])('refused in %s', (name) => {
    const r = classifyJvmManifest(name, file('1.0.0'), file('1.0.1'));
    expect(r.changes).toEqual([]);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-brace-line-bounded]
  it('many "${${ openers stay linear', () => {
    const run = (n: number): number => {
      const t = performance.now();
      classifyJvmManifest('build.gradle', live, live + ('"${${'.repeat(800) + '\n').repeat(n / 800));
      return performance.now() - t;
    };
    run(100);
    const small = run(8_000);
    const full = run(160_000);
    expect(full).toBeLessThan(Math.max(small, 20) * 40);
  });
});

describe('slashy strings and changed-line allow-list', () => {
  const mk = (line: (v: string) => string) => (v: string): string => `dependencies {\n  implementation("g:a:1.0.0")\n}\n${line(v)}\n`;
  const cases: Array<[string, (v: string) => string]> = [
    ['slashy', (v) => `def r = /"/ // implementation("g:a:${v}")`],
    ['dollar slashy', (v) => `def r = $/ " /$ // implementation("g:a:${v}")`],
    ['slashy then block comment', (v) => `def r = /"/ /* implementation("g:a:${v}") */`],
  ];
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it.each(cases)('%s is refused', (_n, line) => {
    const f = mk(line);
    const r = classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#changed-lines-bare]
  it('a changed line with a trailing comment is refused', () => {
    const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}" // pinned\n}\n`;
    const r = classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#changed-lines-bare]
  it.each([
    ['build.gradle', (v: string) => `dependencies {\n  implementation "g:a:${v}"\n}\n`],
    ['build.gradle', (v: string) => `ext { gv = '${v}' }\ndependencies {\n  implementation "g:a:$gv"\n}\n`],
    ['build.gradle.kts', (v: string) => `dependencies {\n  implementation("g:a:${v}")\n}\n`],
    ['gradle.lockfile', (v: string) => `g:a:${v}=compileClasspath\n`],
    ['pom.xml', (v: string) => `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>${v}</version></dependency></dependencies></project>`],
  ])('a normal patch bump still passes in %s', (name, f) => {
    expect(worstJvmBump([classifyJvmManifest(name, f('1.0.0'), f('1.0.1'))]).bump).toBe('patch');
  });
});

describe('version variables are trusted only when plain and top-level', () => {
  const shadow = (v: string): string => `val v: String by project\ndependencies {\n  implementation("g:a:$v")\n}\ntasks.register("x") {\n  val v = "${v}"\n}\n`;
  // [claims: capabilities/jvm-manifest-bumps#variables-top-level-only]
  it('a shadowing or delegated variable is refused', () => {
    expect(worstJvmBump([classifyJvmManifest('build.gradle.kts', shadow('1.0.0'), shadow('1.0.1'))]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#variables-top-level-only]
  it('a delegated variable alone and an indented one are refused', () => {
    const d = (v: string): string => `val v by extra("${v}")\ndependencies {\n  implementation("g:a:$v")\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle.kts', d('1.0.0'), d('1.0.1'))]).bump).toBe('unknown');
    const i = (v: string): string => `dependencies {\n  implementation("g:a:$v")\n}\nif (true) {\n  val v = "${v}"\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle.kts', i('1.0.0'), i('1.0.1'))]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#variables-top-level-only]
  it.each([
    ['build.gradle.kts', (v: string) => `val v = "${v}"\ndependencies {\n  implementation("g:a:$v")\n}\n`],
    ['build.gradle', (v: string) => `ext { v = '${v}' }\ndependencies {\n  implementation "g:a:$v"\n}\n`],
    ['build.gradle', (v: string) => `ext.v = '${v}'\ndependencies {\n  implementation "g:a:\${v}"\n}\n`],
  ])('plain top-level definitions still work in %s', (name, f) => {
    expect(worstJvmBump([classifyJvmManifest(name, f('1.0.0'), f('1.0.1'))]).bump).toBe('patch');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it.each(['build.gradle', 'build.gradle.kts'])('a backslash before a newline inside a string is refused in %s', (name) => {
    const f = (v: string): string => `def s = 'x \\\nimplementation 'g:a:${v}'\n`;
    const r = classifyJvmManifest(name, f('1.0.0'), f('1.0.1'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
});
