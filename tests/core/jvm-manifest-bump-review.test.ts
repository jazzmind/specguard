import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { autoMergeDecision, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';
import { classifyJvmManifest, worstJvmBump } from '../../src/core/jvm-manifest-bump.js';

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
  candidate: { package: LOG4J, fromVersion: '2.17.1', toVersion: '2.17.2', bump: 'patch', advisoryIds: ['GHSA-1'] },
  findingGone: { scannedHead: 'abc123', remaining: [] },
  shippedHead: 'abc123',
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
      expect(classifyJvmManifest(file, g('https://repo.example/x', '1.0.0'), g('https://repo.example/x', '1.0.1')).refusals, file).toEqual([]);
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
  it('refuses a pom.xml whose chained properties expand past the cap, quickly', () => {
    const chain = (leaf: string): string => {
      let props = `<p3>${leaf}</p3>`;
      for (let i = 2; i >= 0; i -= 1) props += `<p${i}>${ref(`p${i + 1}`).repeat(100)}</p${i}>`;
      const deps = Array.from({ length: 4000 }, (_, i) => `<dependency><groupId>g</groupId><artifactId>a${i}</artifactId><version>${ref('p0')}</version></dependency>`).join('');
      return `<project><properties>${props}</properties><dependencies>${deps}</dependencies></project>`;
    };
    const after = chain('1'.repeat(500));
    expect(after.length).toBeLessThanOrEqual(1_000_000);
    const start = Date.now();
    const r = classifyJvmManifest('pom.xml', chain('2'.repeat(500)), after);
    expect(Date.now() - start).toBeLessThan(1000);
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
    const start = Date.now();
    const r = classifyJvmManifest('build.gradle', 'x', body);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(r.refusals.length).toBeGreaterThan(0);
  });
});
