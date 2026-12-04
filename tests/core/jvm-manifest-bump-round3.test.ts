import { describe, expect, it } from 'vitest';

import { autoMergeDecision, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';
import { classifyJvmManifest, worstJvmBump } from '../../src/core/jvm-manifest-bump.js';
import { lockFor } from '../helpers/jvm-lock.js';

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
    expect(worstJvmBump([classifyJvmManifest('build.gradle', g('1.0.0'), g('1.0.1'), lockFor(g('1.0.0'), g('1.0.1')))]).bump).toBe('patch');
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
    ['build.gradle.kts', (v: string) => `dependencies {\n  implementation("g:a:${v}")\n}\n`],
    ['gradle.lockfile', (v: string) => `g:a:${v}=compileClasspath\n`],
    ['pom.xml', (v: string) => `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>${v}</version></dependency></dependencies></project>`],
  ])('a normal patch bump still passes in %s', (name, f) => {
    expect(worstJvmBump([classifyJvmManifest(name, f('1.0.0'), f('1.0.1'), name.startsWith('build') ? lockFor(f('1.0.0'), f('1.0.1')) : [])]).bump).toBe('patch');
  });
});

describe('a backslash before a newline in a string', () => {
  // [claims: capabilities/jvm-manifest-bumps#gradle-comments-ignored]
  it.each(['build.gradle', 'build.gradle.kts'])('a backslash before a newline inside a string is refused in %s', (name) => {
    const f = (v: string): string => `def s = 'x \\\nimplementation 'g:a:${v}'\n`;
    const r = classifyJvmManifest(name, f('1.0.0'), f('1.0.1'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
});

describe('variables and apply from are refused in Gradle scripts', () => {
  const forms: Array<[string, string, (v: string) => string]> = [
    ['build.gradle', 'ext.set', (v) => `ext.set('v', '${v}')\ndependencies {\n  implementation "g:a:$v"\n}\n`],
    ['build.gradle', "ext['v']", (v) => `ext['v'] = '${v}'\ndependencies {\n  implementation "g:a:$v"\n}\n`],
    ['build.gradle', 'project.ext.set', (v) => `project.ext.set('v', '${v}')\ndependencies {\n  implementation "g:a:\${v}"\n}\n`],
    ['build.gradle', 'setProperty', (v) => `setProperty('v', '${v}')\ndependencies {\n  implementation "g:a:$v"\n}\n`],
    ['build.gradle.kts', 'extra.set', (v) => `extra.set("v", "${v}")\ndependencies {\n  implementation("g:a:$v")\n}\n`],
    ['build.gradle.kts', 'val', (v) => `val v = "${v}"\ndependencies {\n  implementation("g:a:$v")\n}\n`],
    ['build.gradle', 'ext block', (v) => `ext { v = '${v}' }\ndependencies {\n  implementation "g:a:\${v}"\n}\n`],
  ];
  // [claims: capabilities/jvm-manifest-bumps#gradle-literals-only]
  it.each(forms)('%s (%s) is refused', (name, _form, f) => {
    const r = classifyJvmManifest(name, f('1.0.0'), f('1.0.1'));
    expect(r.changes).toEqual([]);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-literals-only]
  it.each([
    ['build.gradle', (v: string) => `apply from: 'versions.gradle'\ndependencies {\n  implementation "g:a:${v}"\n}\n`],
    ['build.gradle.kts', (v: string) => `apply(from = "versions.gradle.kts")\ndependencies {\n  implementation("g:a:${v}")\n}\n`],
  ])('apply from is refused in %s even for a literal bump', (name, f) => {
    const r = classifyJvmManifest(name, f('1.0.0'), f('1.0.1'));
    expect(r.refusals[0]!.reason).toMatch(/apply from/);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-literals-only]
  it('a platform that uses a variable is refused', () => {
    const f = (v: string): string => `dependencies {\n  implementation platform("g:bom:$v")\n  implementation "g:a:${v}"\n}\n`;
    expect(worstJvmBump([classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'))]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-literals-only]
  it.each([
    ['build.gradle', (v: string) => `dependencies {\n  implementation "g:a:${v}"\n}\n`],
    ['build.gradle.kts', (v: string) => `dependencies {\n  implementation("g:a:${v}")\n}\n`],
  ])('a literal patch bump still passes in %s', (name, f) => {
    expect(worstJvmBump([classifyJvmManifest(name, f('1.0.0'), f('1.0.1'), name.startsWith('build') ? lockFor(f('1.0.0'), f('1.0.1')) : [])]).bump).toBe('patch');
  });
});

describe('the lockfile decides what a Gradle script change means', () => {
  const probes: Array<[string, string, (v: string) => string]> = [
    ['dynamic force', 'build.gradle', (v) => `dependencies {\n  implementation "g:a:${v}"\n}\nconfigurations.each { it."resolutionStrategy"."force"("g" + ":a:9.0.0") }\n`],
    ['add() with concatenation', 'build.gradle', (v) => `dependencies {\n  implementation "g:a:${v}"\n  add("runtimeOnly", "g" + ":a:9.0.0")\n}\n`],
    ['map form, name first', 'build.gradle', (v) => `dependencies {\n  implementation "g:a:${v}"\n  runtimeOnly name: 'a', group: 'g', version: '9.0.0'\n}\n`],
    ['withDependencies', 'build.gradle', (v) => `dependencies {\n  implementation "g:a:${v}"\n}\nconfigurations.all { withDependencies { it.add(project.dependencies.create("g:a:9.0.0")) } }\n`],
    ['strictly on the next line', 'build.gradle.kts', (v) => `dependencies {\n  implementation("g:a:${v}") {\n    version { strictly(v9) }\n  }\n}\n`],
  ];
  const honest = (name: string, f: (v: string) => string): ReturnType<typeof classifyJvmManifest> => {
    // The build, not the script, shows 9.0.0 resolved.
    const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
    return classifyJvmManifest(name, f('1.0.0'), f('1.0.1'), [{ file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('9.0.0') }]);
  };
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it.each(probes)('%s with no lockfile is refused', (_n, name, f) => {
    const r = classifyJvmManifest(name, f('1.0.0'), f('1.0.1'));
    expect(worstJvmBump([r]).bump).toBe('unknown');
    expect(r.refusals.map((x) => x.reason).join(' ')).toMatch(/compared only through its gradle\.lockfile/);
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it.each(probes)('%s with a lockfile that shows 9.0.0 is not a patch', (_n, name, f) => {
    const r = honest(name, f);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('a plain literal bump with its lockfile is a patch, and the kind comes from the lockfile', () => {
    const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}"\n}\n`;
    const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
    const r = classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') }]);
    expect(r.changes).toEqual([{ package: 'g:a', from: '1.0.0', to: '1.0.1', bump: 'patch' }]);
    // a module script is judged only by its own lockfile, never the root one
    const m = classifyJvmManifest('sub/build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') }]);
    expect(worstJvmBump([m]).bump).toBe('unknown');
    expect(m.refusals.map((x) => x.reason).join(' ')).toMatch(/no gradle\.lockfile changed beside sub\/build\.gradle/);
    const own = classifyJvmManifest('sub/build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'sub/gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') }]);
    expect(worstJvmBump([own]).bump).toBe('patch');
    // another module's lockfile does not count
    const o = classifyJvmManifest('app/build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'other/gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') }]);
    expect(worstJvmBump([o]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('a script bump whose lockfile shows a different version, or none, is refused', () => {
    const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}"\n}\n`;
    const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
    const diff = classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.2') }]);
    expect(worstJvmBump([diff]).bump).toBe('unknown');
    const unchanged = classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.0') }]);
    expect(worstJvmBump([unchanged]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it.each(['dependencyLocking { lockMode = LockMode.LENIENT }', 'dependencyLocking.unlockAllConfigurations()', 'lockAllConfigurations()'])('a changed line that mentions locking is refused: %s', (line) => {
    const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}"\n}\n${v === '1.0.1' ? line : ''}\n`;
    const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
    const r = classifyJvmManifest('build.gradle', f('1.0.0'), f('1.0.1'), [{ file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') }]);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('the gate gives the script and lockfile together a patch', () => {
    const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}"\n}\n`;
    const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
    const jvmManifests = [
      { file: 'build.gradle', before: f('1.0.0'), after: f('1.0.1') },
      { file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') },
    ];
    expect(autoMergeDecision({ ...base, changedFiles: ['build.gradle', 'gradle.lockfile'], jvmManifests })).toEqual({ eligible: true, failed: [] });
    expect(autoMergeDecision({ ...base, changedFiles: ['build.gradle'], jvmManifests: [jvmManifests[0]!] }).eligible).toBe(false);
  });
});

describe('a pom with profiles is refused', () => {
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('refuses a default-active profile that sets the same property, and passes one without profiles', () => {
    const pom = (v: string, profile: string): string => `<project><properties><v>${v}</v></properties><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>\${v}</version></dependency></dependencies>${profile}</project>`;
    const p = '<profiles><profile><id>x</id><activation><activeByDefault>true</activeByDefault></activation><properties><v>9.0.0</v></properties></profile></profiles>';
    expect(worstJvmBump([classifyJvmManifest('pom.xml', pom('1.0.0', p), pom('1.0.1', p))]).bump).toBe('unknown');
    expect(worstJvmBump([classifyJvmManifest('pom.xml', pom('1.0.0', ''), pom('1.0.1', ''))]).bump).toBe('patch');
  });
});

describe('the gate trusts only manifests that are in changedFiles', () => {
  const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}"\n}\n`;
  const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
  const script = { file: 'build.gradle', before: f('1.0.0'), after: f('1.0.1') };
  const lockfile = { file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') };
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('a lockfile text that is not in changedFiles does not decide', () => {
    expect(autoMergeDecision({ ...base, changedFiles: ['build.gradle'], jvmManifests: [script, lockfile] }).eligible).toBe(false);
    expect(autoMergeDecision({ ...base, changedFiles: ['build.gradle', 'gradle.lockfile'], jvmManifests: [script, lockfile] })).toEqual({ eligible: true, failed: [] });
  });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('a changed manifest whose text is not supplied is refused', () => {
    const d = autoMergeDecision({ ...base, changedFiles: ['build.gradle', 'gradle.lockfile'], jvmManifests: [script] });
    expect(d.eligible).toBe(false);
    expect(d.failed.join(' ')).toMatch(/manifest text not supplied/);
  });
});

describe('the gate refuses duplicate manifest entries', () => {
  const f = (v: string): string => `dependencies {\n  implementation "g:a:${v}"\n}\n`;
  const lock = (v: string): string => `g:a:${v}=compileClasspath\n`;
  const ok = [
    { file: 'build.gradle', before: f('1.0.0'), after: f('1.0.1') },
    { file: 'gradle.lockfile', before: lock('1.0.0'), after: lock('1.0.1') },
  ];
  const run = (extra: Array<{ file: string; before: string; after: string }>): ReturnType<typeof autoMergeDecision> => autoMergeDecision({ ...base, changedFiles: ['build.gradle', 'gradle.lockfile'], jvmManifests: [...ok, ...extra] });
  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-decides]
  it('refuses an exact duplicate and spellings that normalise to one path', () => {
    expect(run([])).toEqual({ eligible: true, failed: [] });
    for (const file of ['gradle.lockfile', './gradle.lockfile', 'build.gradle']) {
      const d = run([{ file, before: 'x', after: 'y' }]);
      expect(d.eligible, file).toBe(false);
      expect(d.failed.join(' '), file).toMatch(/supplied more than once/);
    }
    const win = autoMergeDecision({ ...base, changedFiles: ['app/build.gradle', 'app/gradle.lockfile'], jvmManifests: [{ ...ok[0]!, file: 'app/build.gradle' }, { ...ok[1]!, file: 'app/gradle.lockfile' }, { ...ok[1]!, file: 'app\\gradle.lockfile' }] });
    expect(win.eligible).toBe(false);
  });
});
