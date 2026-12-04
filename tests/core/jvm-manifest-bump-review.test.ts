import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { autoMergeDecision, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';
import { classifyJvmManifest, worstJvmBump } from '../../src/core/jvm-manifest-bump.js';
import { lockFor } from '../helpers/jvm-lock.js';
import { expectLinearGrowth, MAX_CEILING_MS } from '../helpers/timing.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'jvm-manifest-bump');
const fx = (name: string): string => readFileSync(path.join(dir, name), 'utf8');
const LOG4J = 'org.apache.logging.log4j:log4j-core';
const GUAVA = 'com.google.guava:guava';
const ref = (n: string): string => '${' + n + '}';

const base: AutoMergeInput = {
  configEnabled: true,
  flag: true,
  changeType: 'dependency',
  changedFiles: ['pom.xml'],
  candidate: { package: LOG4J, fromVersion: '2.17.1', toVersion: '2.17.2', bump: 'patch', advisoryIds: ['GHSA-1'], advisorySources: ['osv-scanner'] },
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

describe('review round: edit accounting, package match and bounded expansion', () => {
  const POM = (url: string, version: string): string =>
    `<project>\n  <repositories><repository><url>${url}</url></repository></repositories>\n  <dependencies>\n    <dependency>\n      <groupId>g</groupId>\n      <artifactId>a</artifactId>\n      <version>${version}</version>\n    </dependency>\n  </dependencies>\n</project>\n`;

  // [claims: capabilities/jvm-manifest-bumps#refuse-unrecognised-edit]
  it('refuses a pom.xml patch bump beside a repository URL edit carrying the same version text', () => {
    const clean = classifyJvmManifest('pom.xml', POM('https://repo.example/x', '1.0.0'), POM('https://repo.example/x', '1.0.1'));
    expect(clean).toEqual({ changes: [{ package: 'g:a', from: '1.0.0', to: '1.0.1', bump: 'patch' }], refusals: [] });
    const r = classifyJvmManifest('pom.xml', POM('https://repo.example/1.0.0', '1.0.0'), POM('https://repo.example/1.0.1', '1.0.1'));
    expect(r.refusals.length).toBeGreaterThan(0);
    expect(worstJvmBump([r]).bump).toBe('unknown');
  });

  // [claims: capabilities/jvm-manifest-bumps#refuse-unrecognised-edit]
  it('refuses a pom.xml bump beside another element holding the same version text', () => {
    const p = (project: string, dep: string): string =>
      `<project>\n  <version>${project}</version>\n  <dependencies><dependency>\n    <groupId>g</groupId>\n    <artifactId>a</artifactId>\n    <version>${dep}</version>\n  </dependency></dependencies>\n</project>\n`;
    expect(worstJvmBump([classifyJvmManifest('pom.xml', p('1.0.0', '1.0.0'), p('1.0.1', '1.0.1'))]).bump).toBe('unknown');
  });

  // [claims: capabilities/jvm-manifest-bumps#refuse-unrecognised-edit]
  it('refuses a build.gradle and build.gradle.kts patch bump beside a repository URL edit with the same version text', () => {
    for (const file of ['build.gradle', 'build.gradle.kts']) {
      const g = (url: string, v: string): string => `repositories {\n  maven { url "${url}" }\n}\ndependencies {\n  implementation "g:a:${v}"\n}\n`;
      expect(classifyJvmManifest(file, g('https://repo.example/x', '1.0.0'), g('https://repo.example/x', '1.0.1'), lockFor(g('https://repo.example/x', '1.0.0'), g('https://repo.example/x', '1.0.1'))).refusals, file).toEqual([]);
      const r = classifyJvmManifest(file, g('https://repo.example/1.0.0', '1.0.0'), g('https://repo.example/1.0.1', '1.0.1'));
      expect(r.refusals.length, file).toBeGreaterThan(0);
      expect(worstJvmBump([r]).bump).toBe('unknown');
    }
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-lockfile-bump]
  it('refuses a gradle.lockfile bump beside a changed configuration list', () => {
    const lock = (a: string, b: string): string => `# locking\ng:a:${a}\nh:b:2.0.0=${b}\nempty=x\n`;
    const ok = classifyJvmManifest('gradle.lockfile', lock('1.0.0=compileClasspath', 'compileClasspath'), lock('1.0.1=compileClasspath', 'compileClasspath'));
    expect(ok.refusals).toEqual([]);
    expect(ok.changes).toHaveLength(1);
    const conf = classifyJvmManifest('gradle.lockfile', lock('1.0.0=compileClasspath', 'compileClasspath'), lock('1.0.1=compileClasspath', 'compileClasspath,runtimeClasspath'));
    expect(worstJvmBump([conf]).bump).toBe('unknown');
    const same = classifyJvmManifest('gradle.lockfile', lock('1.0.0=compileClasspath', 'compileClasspath'), lock('1.0.1=runtimeClasspath', 'compileClasspath'));
    expect(worstJvmBump([same]).bump).toBe('unknown');
  });

  // [claims: capabilities/jvm-manifest-bumps#gate-reads-jvm-manifests]
  it('refuses a gate decision when the parsed bump is for a different package than the candidate', () => {
    const jvmManifests = [{ file: 'pom.xml', before: fx('pom-patch.before'), after: fx('pom-patch.after') }];
    const other = autoMergeDecision({ ...base, jvmManifests, candidate: { ...base.candidate, package: GUAVA } });
    expect(other.eligible).toBe(false);
    expect(other.failed.join(' | ')).toContain(GUAVA);
    expect(other.failed.join(' | ')).toMatch(/does not bump/);
    expect(autoMergeDecision({ ...base, jvmManifests })).toEqual({ eligible: true, failed: [] });
  });

  // [claims: capabilities/jvm-manifest-bumps#pom-property-bump]
  it('refuses a pom.xml whose chained properties expand past the cap, in linear time', () => {
    const chain = (leaf: string, count = 4000): string => {
      let props = `<p3>${leaf}</p3>`;
      for (let i = 2; i >= 0; i -= 1) props += `<p${i}>${ref(`p${i + 1}`).repeat(100)}</p${i}>`;
      const deps = Array.from({ length: count }, (_, i) => `<dependency><groupId>g</groupId><artifactId>a${i}</artifactId><version>${ref('p0')}</version></dependency>`).join('');
      return `<project><properties>${props}</properties><dependencies>${deps}</dependencies></project>`;
    };
    const after = chain('1'.repeat(500));
    expect(after.length).toBeLessThanOrEqual(1_000_000);
    const before = chain('2'.repeat(500));
    const smallBefore = chain('2'.repeat(500), 400);
    const smallAfter = chain('1'.repeat(500), 400);
    const { result: r } = expectLinearGrowth('chained property expansion', {
      full: () => classifyJvmManifest('pom.xml', before, after),
      small: () => classifyJvmManifest('pom.xml', smallBefore, smallAfter),
    });
    expect(r.changes).toEqual([]);
    expect(r.refusals.map((x) => x.reason).join(' | ')).toMatch(/expan/i);
    const pom = (v: string): string =>
      `<project><properties><a>${ref('b')}</a><b>${v}</b></properties><dependencies><dependency><groupId>g</groupId><artifactId>x</artifactId><version>${ref('a')}</version></dependency></dependencies></project>`;
    expect(classifyJvmManifest('pom.xml', pom('1.0.0'), pom('1.0.1')).changes).toHaveLength(1);
  });

  // [claims: capabilities/jvm-manifest-bumps#gradle-build-bump]
  it('blanks many platform() calls in one linear pass', () => {
    const body = "platform('x')\n".repeat(70_000);
    expect(body.length).toBeLessThanOrEqual(1_000_000);
    const smallBody = "platform('x')\n".repeat(7_000);
    const { result: r } = expectLinearGrowth('platform() calls', {
      full: () => classifyJvmManifest('build.gradle', 'x', body),
      small: () => classifyJvmManifest('build.gradle', 'x', smallBody),
    });
    expect(r.refusals.length).toBeGreaterThan(0);
  });

  // [claims: capabilities/jvm-manifest-bumps#linear-time-on-bounded-input]
  it('timing helper fails a quadratic function and passes a linear one', () => {
    const quadratic = (n: number) => () => {
      let acc = 0;
      for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) acc += Math.sqrt(i ^ j);
      return acc;
    };
    const linear = (n: number) => () => {
      let acc = 0;
      for (let i = 0; i < n * 200; i += 1) acc += Math.sqrt(i);
      return acc;
    };
    expect(() => expectLinearGrowth('quadratic', { full: quadratic(20_000), small: quadratic(2_000) })).toThrow();
    expect(() => expectLinearGrowth('linear', { full: linear(20_000), small: linear(2_000) })).not.toThrow();
  });

  // [claims: capabilities/jvm-manifest-bumps#linear-time-on-bounded-input]
  it('timing helper floors the small time and caps any fallback ceiling at 10 000 ms', () => {
    const noop = () => 1;
    expect(expectLinearGrowth('tiny', { full: noop, small: noop }).result).toBe(1);
    expect(MAX_CEILING_MS).toBe(10_000);
    expect(() => expectLinearGrowth('no reason', { full: noop, small: noop, ceilingMs: 100, ceilingReason: '' })).toThrow(/reason/);
    expect(() => expectLinearGrowth('too high', { full: noop, small: noop, ceilingMs: 10_001, ceilingReason: 'x' })).toThrow(/10000/);
    expect(expectLinearGrowth('ceiling', { full: noop, small: noop, ceilingMs: 100, ceilingReason: 'ratio unstable' }).result).toBe(1);
  });

  // [claims: capabilities/jvm-manifest-bumps#linear-time-on-bounded-input]
  it('no timed test in this capability asserts a fixed 1 000 ms budget', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const f of ['jvm-manifest-bump.test.ts', 'jvm-manifest-bump-review.test.ts', 'jvm-manifest-bump-hardening.test.ts']) {
      expect(readFileSync(path.join(here, f), 'utf8'), f).not.toMatch(/Date\.now\(\)|toBeLessThan\(1000\)/);
    }
  });
});
