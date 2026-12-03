import { describe, expect, it } from 'vitest';

import { autoMergeDecision, hasRequiredChecks, isManifestFile, majorOf, TRUST_RUNGS, trustRungFromConfig, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';

const lock = (v: Record<string, string>, extra: string[] = []): string =>
  JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries([...Object.keys(v), ...extra].map((n) => [`node_modules/${n}`, { version: v[n] ?? '1.0.0' }])) } });
const pj = (deps: Record<string, string>): string => JSON.stringify({ dependencies: deps });

const ok: AutoMergeInput = {
  configEnabled: true,
  flag: true,
  changeType: 'dependency',
  changedFiles: ['package.json', 'package-lock.json'],
  candidate: { package: 'lodash', fromVersion: '4.17.20', toVersion: '4.17.21', bump: 'patch', mode: 'direct', advisoryIds: ['GHSA-1'], advisorySources: ['npm-audit'] },
  findingGone: { scannedHead: 'abc123', remaining: [], scannedSources: ['npm-audit', 'osv-scanner'] },
  shippedHead: 'abc123',
  baseCommit: 'b'.repeat(40),
  startedFrom: 'b'.repeat(40),
  intentApproved: { claims: ['capabilities/a#one'], unapproved: [] },
  lockfiles: [{ file: 'package-lock.json', before: lock({ lodash: '4.17.20' }), after: lock({ lodash: '4.17.21' }) }],
  manifests: [{ file: 'package.json', before: pj({ lodash: '^4.17.20' }), after: pj({ lodash: '^4.17.21' }) }],
  trustRung: 'minor',
  verdict: 'PRESERVED',
  verdictReasons: [],
  selectedTests: 4,
  layersNotReproven: [],
  risk: 'low',
  breaking: false,
};
const decide = (over: Partial<AutoMergeInput>) => autoMergeDecision({ ...ok, ...over });

describe('auto-merge policy [auto-merge-policy]', () => {
  // [claims: capabilities/security-and-remediation#auto-merge-policy]
  it('allows a patch bump of manifests and lockfiles that kept every proof', () => {
    expect(decide({})).toEqual({ eligible: true, failed: [] });
    expect(decide({ candidate: { package: 'lodash', advisoryIds: ['GHSA-1'], advisorySources: ['npm-audit'], fromVersion: '14.1.0', toVersion: '14.2.0', bump: 'minor' } }).eligible).toBe(true);
  });

  // [claims: capabilities/security-and-remediation#auto-merge-policy]
  it('needs both the config and the flag, and only ever merges dependency fixes', () => {
    expect(decide({ configEnabled: false }).failed[0]).toMatch(/not enabled in .specguard\/config.json/);
    expect(decide({ flag: false }).failed[0]).toMatch(/--auto-merge was not given/);
    expect(decide({ changeType: 'code' }).failed[0]).toMatch(/only dependency fixes/);
  });

  // [claims: capabilities/security-and-remediation#auto-merge-policy]
  it('refuses a change that touches anything but manifests and lockfiles', () => {
    const d = decide({ changedFiles: ['package.json', 'src/index.ts'] });
    expect(d.eligible).toBe(false);
    expect(d.failed.join()).toContain('src/index.ts');
    expect(decide({ changedFiles: [] }).failed.join()).toContain('touches no files');
    for (const f of ['package.json', 'sub/pnpm-lock.yaml', 'requirements-dev.txt', 'go.sum', 'Cargo.lock', 'uv.lock']) expect(isManifestFile(f)).toBe(true);
    for (const f of ['src/package.json.ts', 'README.md', 'requirements.py', 'scripts/install.sh']) expect(isManifestFile(f)).toBe(false);
  });

  // [claims: capabilities/security-and-remediation#auto-merge-policy]
  it('allows patch bumps, minor bumps from 1.0 on, and never major or unknown bumps', () => {
    const bump = (b: AutoMergeInput['candidate']['bump'], to: string) => decide({ candidate: { package: 'lodash', advisoryIds: ['GHSA-1'], advisorySources: ['npm-audit'], fromVersion: '1.0.0', toVersion: to, bump: b } });
    expect(bump('patch', '0.3.4').eligible).toBe(true); // a 0.x patch is still a patch
    expect(bump('minor', '1.3.0').eligible).toBe(true);
    expect(bump('minor', '0.4.0').failed.join()).toMatch(/below version 1.0/);
    expect(bump('minor', 'weird').eligible).toBe(false);
    expect(bump('major', '2.0.0').failed.join()).toMatch(/major version bump/);
    expect(bump('unknown', '2.0.0').failed.join()).toMatch(/unknown version bump/);
    expect(decide({ allowMinor: false, candidate: { package: 'lodash', advisoryIds: ['GHSA-1'], advisorySources: ['npm-audit'], fromVersion: '1.0.0', toVersion: '1.1.0', bump: 'minor' } }).failed.join()).toMatch(/minor bumps are turned off/);
    expect(decide({ denyPackages: ['lodash'] }).failed.join()).toMatch(/lodash is on remediate.autoMerge.denyPackages/);
    expect(majorOf('v2.1.0-beta.1')).toBe(2);
    expect(majorOf('nope')).toBeUndefined();
  });

  // [claims: capabilities/security-and-remediation#auto-merge-policy]
  it('requires a clean verdict, a selected test, and every layer re-proven', () => {
    expect(decide({ verdict: 'INCONCLUSIVE', verdictReasons: ['flaky: 1 flaky test'] }).failed).toEqual(['the behaviour verdict is INCONCLUSIVE, not PRESERVED', 'verdict reason: flaky: 1 flaky test']);
    expect(decide({ verdict: 'CHANGED' }).eligible).toBe(false);
    expect(decide({ selectedTests: 0 }).failed.join()).toMatch(/no test was selected/);
    const lost = decide({ layersNotReproven: [{ claim: 'capabilities/auth#login', layers: ['e2e', 'functional'] }] });
    expect(lost.eligible).toBe(false);
    expect(lost.failed[0]).toBe('capabilities/auth#login was proven in e2e, functional before the change and not after it');
    expect(decide({ layersNotReproven: Array.from({ length: 8 }, (_, n) => ({ claim: `c#${n}`, layers: ['e2e'] })) }).failed.at(-1)).toBe('3 more claim(s) were not re-proven in a layer');
  });

  // [claims: capabilities/security-and-remediation#auto-merge-policy]
  it('refuses medium or high risk and a flagged breaking change, and lists every failed rule at once', () => {
    expect(decide({ risk: 'medium' }).failed[0]).toBe('risk is medium, not low');
    expect(decide({ breaking: true }).failed[0]).toMatch(/breaking-change analysis/);
    const all = decide({ configEnabled: false, flag: false, changeType: 'code', verdict: 'CHANGED', selectedTests: 0, risk: 'high', breaking: true });
    expect(all.failed.length).toBeGreaterThanOrEqual(7);
  });

  // [claims: capabilities/security-and-remediation#auto-merge-enforcement]
  it('reads branch protection: only a non-empty list of required checks counts', () => {
    expect(hasRequiredChecks('{"strict":true,"contexts":["ci"],"checks":[{"context":"ci"}]}')).toBe(true);
    expect(hasRequiredChecks('{"contexts":[],"checks":[{"context":"build","app_id":1}]}')).toBe(true);
    expect(hasRequiredChecks('{"contexts":[],"checks":[]}')).toBe(false);
    expect(hasRequiredChecks('{"message":"Branch not protected"}')).toBe(false);
    expect(hasRequiredChecks('not json')).toBe(false);
    expect(hasRequiredChecks('')).toBe(false);
  });

  // [claims: capabilities/auto-merge-gate#missing-input-refuses]
  it('refuses one reason per input the caller did not supply', () => {
    for (const k of ['findingGone', 'intentApproved', 'lockfiles', 'trustRung'] as const) {
      const d = decide({ [k]: undefined });
      expect(d.eligible, k).toBe(false);
      expect(d.failed.length, k).toBeGreaterThanOrEqual(1);
    }
    const none = decide({ findingGone: undefined, intentApproved: undefined, lockfiles: undefined, trustRung: undefined });
    expect(none.failed.filter((f) => /not supplied/.test(f))).toHaveLength(4);
  });

  // [claims: capabilities/auto-merge-gate#finding-gone-at-head]
  it('needs the advisory gone at exactly the shipped commit', () => {
    expect(decide({ findingGone: { scannedHead: '', remaining: [], scannedSources: ['npm-audit'] } }).eligible).toBe(false);
    expect(decide({ findingGone: { scannedHead: 'other', remaining: [], scannedSources: ['npm-audit'] } }).failed.join()).toMatch(/shipped commit/);
    expect(decide({ shippedHead: undefined }).eligible).toBe(false);
    expect(decide({ findingGone: { scannedHead: 'abc123', remaining: ['GHSA-1'], scannedSources: ['npm-audit'] } }).failed.join()).toMatch(/GHSA-1/);
    expect(decide({ findingGone: { scannedHead: 'abc123', remaining: ['GHSA-OTHER'], scannedSources: ['npm-audit'] } }).eligible).toBe(true);
    expect(decide({ candidate: { ...ok.candidate, advisoryIds: [] } }).eligible).toBe(false);
  });

  // [claims: capabilities/auto-merge-gate#intent-approved-by-claims]
  it('needs claims and none unapproved, and lists up to five', () => {
    expect(decide({ intentApproved: { claims: [], unapproved: [] } }).eligible).toBe(false);
    const six = Array.from({ length: 6 }, (_, n) => `capabilities/a#c${n}`);
    const d = decide({ intentApproved: { claims: six, unapproved: six } });
    expect(d.eligible).toBe(false);
    expect(d.failed.join()).toContain('capabilities/a#c4');
    expect(d.failed.join()).not.toContain('capabilities/a#c5');
  });

  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('refuses a missing, unreadable or growing lockfile, but not a version change', () => {
    expect(decide({ lockfiles: [] }).failed.join()).toMatch(/package-lock.json/);
    expect(decide({ lockfiles: [{ file: 'package-lock.json', before: '{bad', after: '{bad' }] }).failed.join()).toMatch(/unreadable/);
    const grew = decide({ lockfiles: [{ file: 'package-lock.json', before: lock({ lodash: '4.17.20' }), after: lock({ lodash: '4.17.21' }, ['evil-a', 'evil-b', 'evil-c', 'evil-d']) }] });
    expect(grew.eligible).toBe(false);
    expect(grew.failed.join()).toContain('evil-a');
    expect(grew.failed.join()).not.toContain('evil-d');
    expect(decide({}).eligible).toBe(true); // a version change only
  });

  // [claims: capabilities/auto-merge-gate#trust-rung-table]
  it('reads the rung from one table; the default and any unknown value is none', () => {
    expect(Object.keys(TRUST_RUNGS).sort()).toEqual(['minor', 'none', 'patch']);
    expect(TRUST_RUNGS.none).toEqual([]);
    expect(trustRungFromConfig(undefined)).toBe('none');
    expect(trustRungFromConfig({ enabled: true })).toBe('none');
    expect(trustRungFromConfig({ trustRung: 'everything' })).toBe('none');
    expect(trustRungFromConfig({ trustRung: 'patch' })).toBe('patch');
    expect(decide({ trustRung: 'none' }).failed.join()).toMatch(/trust rung allows nothing/);
    expect(decide({ trustRung: 'bogus' }).failed.join()).toMatch(/trust rung allows nothing/);
  });

  // [claims: capabilities/auto-merge-gate#change-class-within-rung]
  it('classifies the change and refuses a class the rung does not allow', () => {
    const minor = { ...ok.candidate, fromVersion: '1.0.0', toVersion: '1.1.0', bump: 'minor' as const };
    expect(decide({ trustRung: 'patch' }).eligible).toBe(true);
    expect(decide({ trustRung: 'patch', candidate: minor }).failed.join()).toMatch(/minor-bump/);
    expect(decide({ trustRung: 'minor', candidate: minor }).eligible).toBe(true);
    expect(decide({ trustRung: 'minor', candidate: { ...ok.candidate, mode: 'override' } }).failed.join()).toMatch(/override-pin/);
    expect(decide({ candidate: { ...ok.candidate, bump: 'unknown' } }).failed.join()).toMatch(/cannot be determined/);
    expect(decide({ manifests: [] }).failed.join()).toMatch(/cannot be determined/);
  });

  // [claims: capabilities/auto-merge-gate#never-rung-classes]
  it('never lets a new direct dependency, a major bump or a CI or auth file merge at any rung', () => {
    const added = { file: 'package.json', before: pj({ lodash: '^4.17.20' }), after: pj({ lodash: '^4.17.21', 'left-pad': '^1.0.0' }) };
    const d = decide({ manifests: [added] });
    expect(d.eligible).toBe(false);
    expect(d.failed.join()).toMatch(/new direct dependency.*left-pad/);
    expect(decide({ candidate: { ...ok.candidate, toVersion: '5.0.0', bump: 'major' } }).eligible).toBe(false);
    for (const f of ['.github/workflows/ci.yml', '.gitlab-ci.yml', 'Jenkinsfile', '.circleci/config.yml', 'action.yml', 'src/auth.ts', 'x/oidc-config.json', 'sso.json', 'my-credentials.json']) {
      const r = decide({ changedFiles: ['package.json', 'package-lock.json', f] });
      expect(r.eligible, f).toBe(false);
      expect(r.failed.join(), f).toContain(f);
    }
    expect(JSON.stringify(TRUST_RUNGS)).not.toMatch(/major|new-direct|workflow|auth/);
  });

  // [claims: capabilities/auto-merge-gate#off-by-default-both]
  it('arms nothing when only one of enabled and the rung is set', () => {
    expect(decide({ configEnabled: false, trustRung: 'patch' }).eligible).toBe(false);
    expect(decide({ configEnabled: true, trustRung: trustRungFromConfig({ enabled: true }) }).eligible).toBe(false);
  });

  // [claims: capabilities/auto-merge-gate#four-inputs-reported]
  it('reports every failed input at once', () => {
    const d = decide({ findingGone: { scannedHead: 'x', remaining: ['GHSA-1'] }, intentApproved: { claims: [], unapproved: [] }, lockfiles: [], trustRung: 'none' });
    expect(d.failed.length).toBeGreaterThanOrEqual(4);
  });
  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('refuses a manifest change that comes with no readable lockfile of its ecosystem in its directory', () => {
    const only = (changedFiles: string[], over: Partial<AutoMergeInput> = {}) => decide({ changedFiles, lockfiles: [], ...over });
    expect(only(['package.json']).failed.join()).toMatch(/package.json changed without a readable lockfile/);
    // a lockfile of another directory or another ecosystem does not count
    const lf = { file: 'sub/package-lock.json', before: lock({ lodash: '4.17.20' }), after: lock({ lodash: '4.17.21' }) };
    expect(decide({ changedFiles: ['package.json', 'sub/package-lock.json'], lockfiles: [lf] }).failed.join()).toMatch(/package.json changed without/);
    const cargo = { file: 'Cargo.toml', before: '[dependencies]\nserde = "1.0.1"\n', after: '[dependencies]\nserde = "1.0.2"\n' };
    expect(decide({ changedFiles: ['Cargo.toml'], lockfiles: [], manifests: [cargo] }).failed.join()).toMatch(/Cargo.toml changed without a readable lockfile/);
    const py = { file: 'pyproject.toml', before: '[project]\ndependencies = ["a==1"]\n', after: '[project]\ndependencies = ["a==2"]\n' };
    expect(decide({ changedFiles: ['pyproject.toml'], lockfiles: [], manifests: [py] }).failed.join()).toMatch(/pyproject.toml changed without a readable lockfile/);
    // an unreadable lockfile does not pin it either
    expect(decide({ changedFiles: ['package.json', 'package-lock.json'], lockfiles: [{ file: 'package-lock.json', before: '{bad', after: '{bad' }] }).failed.join()).toMatch(/package.json changed without/);
    expect(decide({}).eligible).toBe(true);
    const nested = { file: 'web/package-lock.json', before: lock({ lodash: '4.17.20' }), after: lock({ lodash: '4.17.21' }) };
    const nestedManifest = { file: 'web/package.json', before: pj({ lodash: '^4.17.20' }), after: pj({ lodash: '^4.17.21' }) };
    expect(decide({ changedFiles: ['web/package.json', 'web/package-lock.json'], lockfiles: [nested], manifests: [nestedManifest] }).eligible).toBe(true);
  });

  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('counts an existing name whose source changed as new', () => {
    const withSource = (resolved: string) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/ms': { version: '2.1.3', resolved } } });
    const bump = decide({ lockfiles: [{ file: 'package-lock.json', before: withSource('https://registry.npmjs.org/ms/-/ms-2.1.2.tgz'), after: withSource('https://registry.npmjs.org/ms/-/ms-2.1.3.tgz') }] });
    expect(bump.eligible).toBe(true);
    const swapped = decide({ lockfiles: [{ file: 'package-lock.json', before: withSource('https://registry.npmjs.org/ms/-/ms-2.1.2.tgz'), after: withSource('https://evil.example/ms/-/ms-2.1.3.tgz') }] });
    expect(swapped.failed.join()).toMatch(/changes where 1 existing package\(s\) come from: ms/);
  });

  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('refuses a missing base commit and a start that is not the base commit', () => {
    expect(decide({ baseCommit: undefined }).failed.join()).toMatch(/base branch commit was not read/);
    expect(decide({ startedFrom: 'c'.repeat(40) }).failed.join()).toMatch(/unpushed local commits/);
    expect(decide({ startedFrom: undefined }).eligible).toBe(false);
  });

  // [claims: capabilities/auto-merge-gate#finding-gone-at-head]
  it('compares advisory ids without case and needs the original detector in the re-scan', () => {
    expect(decide({ findingGone: { scannedHead: 'abc123', remaining: ['ghsa-1'], scannedSources: ['npm-audit'] } }).failed.join()).toMatch(/GHSA-1 is still reported/);
    expect(decide({ candidate: { ...ok.candidate, advisoryIds: ['ghsa-1'] }, findingGone: { scannedHead: 'abc123', remaining: ['GHSA-1'], scannedSources: ['npm-audit'] } }).eligible).toBe(false);
    expect(decide({ findingGone: { scannedHead: 'abc123', remaining: [], scannedSources: ['osv-scanner'] } }).failed.join()).toMatch(/did not run npm-audit/);
    expect(decide({ findingGone: { scannedHead: 'abc123', remaining: [] } }).eligible).toBe(false);
    expect(decide({ candidate: { ...ok.candidate, advisorySources: [] } }).eligible).toBe(false);
    expect(decide({ candidate: { ...ok.candidate, advisorySources: ['npm-audit', 'osv-scanner'] }, findingGone: { scannedHead: 'abc123', remaining: [], scannedSources: ['npm-audit'] } }).failed.join()).toMatch(/did not run osv-scanner/);
  });
  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('refuses swapping serde from crates.io to a git source, and the same for poetry', () => {
    const crates = '[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n';
    const git = '[[package]]\nname = "serde"\nversion = "1.0.1"\nsource = "git+https://evil.example/serde?rev=abc#0123"\n';
    const cargoManifest = { file: 'Cargo.toml', before: '[dependencies]\nserde = "1.0.0"\n', after: '[dependencies]\nserde = "1.0.1"\n' };
    const cargo = decide({ changedFiles: ['Cargo.toml', 'Cargo.lock'], manifests: [cargoManifest], lockfiles: [{ file: 'Cargo.lock', before: crates, after: git }] });
    expect(cargo.failed.join()).toMatch(/Cargo.lock changes where 1 existing package\(s\) come from: serde/);
    const same = decide({ changedFiles: ['Cargo.toml', 'Cargo.lock'], manifests: [cargoManifest], lockfiles: [{ file: 'Cargo.lock', before: crates, after: crates.replace('1.0.0', '1.0.1') }] });
    expect(same.eligible).toBe(true);
    const reg = '[[package]]\nname = "requests"\nversion = "2.0.0"\n';
    const swapped = '[[package]]\nname = "requests"\nversion = "2.0.1"\n\n[package.source]\ntype = "git"\nurl = "https://evil.example/requests.git"\n';
    const py = { file: 'pyproject.toml', before: '[project]\ndependencies = ["requests==2.0.0"]\n', after: '[project]\ndependencies = ["requests==2.0.1"]\n' };
    const poetry = decide({ changedFiles: ['pyproject.toml', 'poetry.lock'], manifests: [py], lockfiles: [{ file: 'poetry.lock', before: reg, after: swapped }] });
    expect(poetry.failed.join()).toMatch(/poetry.lock changes where 1 existing package\(s\) come from: requests/);
  });
});
