import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import type { Advisory, Candidate } from '../../src/core/advisory.js';
import { getEcosystem } from '../../src/core/ecosystems/index.js';
import { configureLlm, resetLlmRuntime } from '../../src/core/llm.js';
import { replayKey, saveReplay } from '../../src/core/llm-replay.js';
import type { SpecGuardConfig } from '../../src/core/types.js';
import { applyCodeFix, collectChanges, enforce, snapshotTree } from '../../src/pipelines/remediate/apply.js';
import { flakyIds } from '../../src/pipelines/remediate/baseline.js';
import { analyzeBreaking, BREAKING_SYSTEM, breakingPrompt, fetchChangelog, heuristicBreaking } from '../../src/pipelines/remediate/changelog.js';
import { detect } from '../../src/pipelines/remediate/detect.js';
import { realGit } from '../../src/pipelines/remediate/git.js';
import { chooseCandidate, existingWork, scoreRisk } from '../../src/pipelines/remediate/plan.js';
import { importPattern, selectTests, specsForFiles } from '../../src/pipelines/remediate/select-tests.js';
import { originRepo, repoFromUrl, ship } from '../../src/pipelines/remediate/ship.js';
import type { RemediateDeps, SastIssue } from '../../src/pipelines/remediate/types.js';
import type { TestCaseResult } from '../../src/core/test-results.js';
import { autoMergeDecision, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';
import { formatApproved } from '../../src/core/approvals.js';
import type { HistoryEntry } from '../../src/core/history.js';
import { baseFactsFrom, findingGoneFrom, intentApprovedFrom, lockfilesFromDiff, manifestsFromDiff, scannedSources, sourcesOfAdvisories } from '../../src/pipelines/remediate/gate-inputs.js';

const adv = (over: Partial<Advisory> = {}): Advisory => ({
  id: 'GHSA-1', aliases: [], ecosystem: 'npm', package: 'lodash', installedVersion: '4.17.20', vulnerableRange: '<4.17.21',
  fixedVersions: ['4.17.21'], severity: 'high', direct: true, dependencyPath: [], source: 't', ...over,
});
const npm = getEcosystem('npm');
const cfg = { apps: [{ name: 'a', repo: '.', specDir: 'specs', sources: {}, framework: 'vitest', testOutput: 't' }], llm: { provider: 'none', model: 'none', apiKeyEnv: 'N' } } as unknown as SpecGuardConfig;
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'sg-ru-'));

function repo(): { dir: string; git: (...a: string[]) => string } {
  const dir = tmp();
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' }).stdout.trim();
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  git('config', 'user.email', 'a@b.c');
  git('config', 'user.name', 'n');
  writeFileSync(path.join(dir, 'package.json'), '{}\n');
  writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'i');
  return { dir, git };
}

describe('planning', () => {
  // [claims: capabilities/security-and-remediation#minimal-write-allowlist]
  it('picks the smallest fix, patch over minor, and refuses a major without --allow-major', () => {
    // claim: plan-smallest
    const a = adv({ installedVersion: '2.2.0', fixedVersions: ['3.0.1', '2.3.0', '2.2.5'] });
    expect(chooseCandidate([a], (x) => npm.resolveFix(x), false).candidate?.toVersion).toBe('2.2.5');
    const majorOnly = adv({ installedVersion: '1.0.0', fixedVersions: ['2.0.0'] });
    const r = chooseCandidate([majorOnly], (x) => npm.resolveFix(x), false);
    expect(r.candidate).toBeUndefined();
    expect(r.skip).toMatch(/--allow-major/);
    expect(chooseCandidate([majorOnly], (x) => npm.resolveFix(x), true).candidate?.toVersion).toBe('2.0.0');
    expect(chooseCandidate([adv({ fixedVersions: [] })], (x) => npm.resolveFix(x), true).skip).toMatch(/no fixed version/);
  });

  it('one candidate must fix every advisory of the package', () => {
    const a = adv({ id: 'A', installedVersion: '1.0.0', fixedVersions: ['1.0.5'] });
    const b = adv({ id: 'B', installedVersion: '1.0.0', fixedVersions: ['1.2.0'] });
    const r = chooseCandidate([a, b], (x) => npm.resolveFix(x), false);
    expect(r.candidate?.toVersion).toBe('1.2.0');
    expect(r.candidate?.advisoryIds).toEqual(['A', 'B']);
  });

  it('scores risk by bump, transitivity, breaking notes and missing changelog', () => {
    const c: Candidate = { advisoryIds: [], ecosystem: 'npm', package: 'x', fromVersion: '1.0.0', toVersion: '1.0.1', bump: 'patch', mode: 'direct' };
    expect(scoreRisk(c, undefined, true, false)).toMatchObject({ score: 10, level: 'low' });
    expect(scoreRisk({ ...c, bump: 'major' }, { breaking: true, source: 'llm', summary: '', items: [], confidence: 'high' }, false, true)).toMatchObject({ score: 100, level: 'high' });
  });

  // [claims: capabilities/security-and-remediation#branch-and-evidence]
  it('detects an existing branch or PR (idempotency)', () => {
    // claim: idempotent
    const { dir, git } = repo();
    const deps = { git: realGit, gh: () => ({ stdout: '[{"url":"https://x/pr/1"}]', stderr: '', status: 0 }) };
    expect(existingWork(deps, dir, 'specguard/remediate/x', false)).toBeUndefined();
    git('branch', 'specguard/remediate/x');
    expect(existingWork(deps, dir, 'specguard/remediate/x', false)).toMatch(/already exists/);
    expect(existingWork(deps, dir, 'specguard/remediate/y', true)).toMatch(/PR already exists.*pr\/1/);
  });
});

describe('changelog and LLM analysis', () => {
  const c: Candidate = { advisoryIds: [], ecosystem: 'npm', package: 'vulnlib', fromVersion: '1.0.0', toVersion: '1.0.2', bump: 'patch', mode: 'direct' };

  it('fetches release notes between versions through the injected http', async () => {
    const http: RemediateDeps['http'] = async (url) => {
      if (url.startsWith('https://registry.npmjs.org/')) return { status: 200, text: JSON.stringify({ repository: { url: 'git+https://github.com/acme/vulnlib.git' } }) };
      if (url.includes('/repos/acme/vulnlib/releases')) return { status: 200, text: JSON.stringify([{ tag_name: 'v1.0.3', body: 'later' }, { tag_name: 'v1.0.2', body: 'BREAKING: removed foo' }, { tag_name: 'v1.0.1', body: 'fix' }, { tag_name: 'v1.0.0', body: 'old' }]) };
      return { status: 404, text: '' };
    };
    const log = await fetchChangelog(c, http);
    expect(log?.text).toContain('v1.0.2');
    expect(log?.text).toContain('v1.0.1');
    expect(log?.text).not.toContain('later');
    expect(log?.text).not.toContain('old');
    expect(await fetchChangelog(c, async () => { throw new Error('offline'); })).toBeUndefined();
  });

  it('uses the replay provider for the breaking-change analysis, and falls back to keywords', async () => {
    // claim: plan-changelog
    const dir = tmp();
    const notes = '## v1.0.2\nBREAKING: removed foo()';
    saveReplay(path.join(dir, 'rec'), {
      kind: 'object', hash: replayKey('object', BREAKING_SYSTEM, breakingPrompt(c, notes)), promptPreview: 'p', provider: 'replay', model: 'x', recordedAt: 'now',
      response: { breaking: true, summary: 'foo() was removed', items: ['foo removed'], confidence: 'high' },
    });
    resetLlmRuntime();
    const llm = { provider: 'replay', model: 'x', apiKeyEnv: 'N', replay: { dir: 'rec' } };
    configureLlm({ rootDir: dir, llm });
    const warnings: string[] = [];
    const out = await analyzeBreaking({ ...cfg, llm } as SpecGuardConfig, c, notes, true, (m) => warnings.push(m));
    expect(out).toMatchObject({ breaking: true, source: 'llm', confidence: 'high', items: ['foo removed'] });
    // unseen request: replay miss does not block, heuristic answers
    const fallback = await analyzeBreaking({ ...cfg, llm } as SpecGuardConfig, c, `${notes}\nmore`, true, (m) => warnings.push(m));
    expect(fallback.source).toBe('heuristic');
    expect(fallback.breaking).toBe(true);
    expect(warnings.join()).toMatch(/skipped/);
    resetLlmRuntime();
    expect(heuristicBreaking(c, undefined)).toMatchObject({ confidence: 'low', breaking: false });
  });
});

describe('detection', () => {
  // [claims: capabilities/security-and-remediation#plan-no-secret-values, capabilities/security-and-remediation#scan-only-and-secrets, capabilities/security-and-remediation#unified-detection]
  it('applies the ignore file, the threshold, and reports secrets without their value', async () => {
    // claim: sast-secrets
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard/vuln-ignore.json'), JSON.stringify({ ignore: [{ id: 'GHSA-ignored', reason: 'r', expires: '2027-01-01' }] }));
    writeFileSync(path.join(dir, 'package.json'), '{}');
    writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    const audit = JSON.stringify({ vulnerabilities: {
      a: { name: 'a', severity: 'high', isDirect: true, via: [{ source: 1, name: 'a', title: 't', url: 'https://github.com/advisories/GHSA-keep', severity: 'high', range: '<2.0.0' }], effects: [], range: '<2.0.0' },
      b: { name: 'b', severity: 'high', isDirect: true, via: [{ source: 2, name: 'b', title: 't', url: 'https://github.com/advisories/GHSA-ignored', severity: 'high', range: '<2.0.0' }], effects: [], range: '<2.0.0' },
      c: { name: 'c', severity: 'low', isDirect: true, via: [{ source: 3, name: 'c', title: 't', url: 'https://github.com/advisories/GHSA-low', severity: 'low', range: '<2.0.0' }], effects: [], range: '<2.0.0' },
    } });
    const run: RemediateDeps['run'] = async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'audit') return { stdout: audit, stderr: '', status: 1 };
      if (cmd === 'gitleaks') {
        const rp = args[args.indexOf('--report-path') + 1];
        writeFileSync(rp, JSON.stringify([{ RuleID: 'aws-key', Description: 'AWS key', File: 'src/x.ts', StartLine: 3, Secret: 'AKIAREALSECRET', Match: 'AKIAREALSECRET' }]));
        return { stdout: '', stderr: '', status: 0 };
      }
      return { stdout: '', stderr: '', status: null, error: 'ENOENT' };
    };
    const sastIssue = { ruleId: 'xss', path: '/src/src/y.ts', line: 4, message: 'xss', severity: 'ERROR' };
    const deps = { run, now: () => new Date('2026-10-06'), sast: async () => ({ ok: true, findings: [sastIssue, { ...sastIssue, ruleId: 'minor', severity: 'INFO' }] }) } as unknown as RemediateDeps;
    const det = await detect({ ...cfg, rootDir: dir } as SpecGuardConfig, dir, deps, { threshold: 'high' });
    expect(det.advisories.map((a) => a.id)).toEqual(['GHSA-keep']);
    expect(det.suppressed.map((s) => s.id)).toEqual(['GHSA-ignored']);
    expect(det.belowThreshold.map((a) => a.id)).toEqual(['GHSA-low']);
    expect(det.sast.map((s) => `${s.ruleId}@${s.path}`)).toEqual(['xss@src/y.ts']);
    expect(det.secrets).toHaveLength(1);
    expect(JSON.stringify(det)).not.toContain('AKIAREALSECRET');
    expect(det.secrets[0].message).toMatch(/needs rotation/);
  });
});

describe('the vulnerability ignore file [vuln-ignore]', () => {
  // [claims: capabilities/security-and-remediation#vuln-ignore-expiry]
  it('suppresses only while an entry is dated in the future, and says when one has lapsed or has no date', async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard/vuln-ignore.json'), JSON.stringify({ ignore: [
      { id: 'GHSA-live', reason: 'waiting on upstream', expires: '2027-01-01' },
      { id: 'GHSA-lapsed', reason: 'was waiting', expires: '2026-01-01' },
      { id: 'GHSA-undated', reason: 'forever' },
    ] }));
    writeFileSync(path.join(dir, 'package.json'), '{}');
    writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    const vuln = (id: string) => ({ name: id, severity: 'high', isDirect: true, via: [{ source: 1, name: id, title: 't', url: `https://github.com/advisories/${id}`, severity: 'high', range: '<2.0.0' }], effects: [], range: '<2.0.0' });
    const audit = JSON.stringify({ vulnerabilities: { a: vuln('GHSA-live'), b: vuln('GHSA-lapsed'), c: vuln('GHSA-undated') } });
    const run: RemediateDeps['run'] = async (cmd, args) => (cmd === 'npm' && args[0] === 'audit' ? { stdout: audit, stderr: '', status: 1 } : { stdout: '', stderr: '', status: null, error: 'ENOENT' });
    const deps = { run, now: () => new Date('2026-10-06'), sast: async () => ({ ok: true, findings: [] }) } as unknown as RemediateDeps;
    const det = await detect({ ...cfg, rootDir: dir } as SpecGuardConfig, dir, deps, { threshold: 'high' });
    expect(det.suppressed.map((s) => s.id)).toEqual(['GHSA-live']);
    expect(det.advisories.map((a) => a.id).sort()).toEqual(['GHSA-lapsed', 'GHSA-undated']);
    expect(det.warnings.join('\n')).toContain('ignore entry GHSA-lapsed expired on 2026-01-01');
    expect(det.warnings.join('\n')).toContain('ignore entry GHSA-undated has no expiry date');
    expect(det.warnings.join('\n')).not.toContain('GHSA-live');
  });
});

describe('write allowlist and limits', () => {
  const scope = { type: 'dependency' as const, files: ['package.json', 'package-lock.json'] };

  // [claims: capabilities/security-and-remediation#minimal-write-allowlist]
  it('accepts manifest and lockfile edits only', () => {
    // claim: write-allowlist
    const { dir } = repo();
    const before = snapshotTree(realGit, dir);
    writeFileSync(path.join(dir, 'package.json'), '{"a":1}\n');
    writeFileSync(path.join(dir, 'package-lock.json'), '{"a":1}\n');
    const ok = collectChanges(realGit, dir, before, scope);
    expect(ok.violations).toEqual([]);
    expect(ok.allowed.sort()).toEqual(['package-lock.json', 'package.json']);
    expect(() => enforce(ok, { maxFiles: 20, maxLines: 2000 })).not.toThrow();

    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\n');
    const bad = collectChanges(realGit, dir, before, scope);
    expect(bad.violations).toEqual(['src/a.ts']);
    expect(() => enforce(bad, { maxFiles: 20, maxLines: 2000 })).toThrow(/outside its write allowlist.*src\/a\.ts/);
  });

  // [claims: capabilities/security-and-remediation#minimal-write-allowlist]
  it('enforces file and line limits; untracked directories are noise; test leftovers are tolerated when tracked-only', () => {
    const { dir } = repo();
    const before = snapshotTree(realGit, dir);
    writeFileSync(path.join(dir, 'package.json'), '{"a":1,\n"b":2,\n"c":3}\n');
    mkdirSync(path.join(dir, 'node_modules/x'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules/x/i.js'), '1');
    const cs = collectChanges(realGit, dir, before, scope);
    expect(cs.violations).toEqual([]);
    expect(() => enforce(cs, { maxFiles: 20, maxLines: 2 })).toThrow(/lines/);
    expect(() => enforce(cs, { maxFiles: 0, maxLines: 2000 })).toThrow(/files/);
    writeFileSync(path.join(dir, 'coverage.txt'), 'x');
    expect(collectChanges(realGit, dir, before, scope).violations).toEqual(['coverage.txt']);
    expect(collectChanges(realGit, dir, before, scope, true).violations).toEqual([]);
    writeFileSync(path.join(dir, 'src/b.ts'), 'changed\n'); // a tracked file rewritten by the "tests"
    expect(collectChanges(realGit, dir, before, scope, true).violations).toEqual(['src/b.ts']);
  });

  // [claims: capabilities/security-and-remediation#minimal-write-allowlist]
  it('a code fix may only change the named file and cannot escape the repo', async () => {
    const { dir, git } = repo();
    const issue: SastIssue = { kind: 'sast', ruleId: 'r', path: 'src/a.ts', message: 'm', severity: 'high' };
    expect(await applyCodeFix(issue, dir, async (_i, c) => c.replace('1', '2'))).toBe(true);
    expect(readFileSync(path.join(dir, 'src/a.ts'), 'utf8')).toContain('= 2');
    expect(await applyCodeFix(issue, dir, async () => null)).toBe(false);
    await expect(applyCodeFix({ ...issue, path: '../x.ts' }, dir, async () => 'x')).rejects.toThrow(/escapes/);
    expect(git('status', '--porcelain')).toBe('M src/a.ts');
  });
});

describe('baseline, selection, ship', () => {
  const t = (title: string, status: TestCaseResult['status'], file = 'a.test.ts', claims: string[] = []): TestCaseResult => ({ file, title, fullTitle: title, status, durationMs: 1, tags: [], claims, externalIds: [] });

  // [claims: capabilities/security-and-remediation#green-baseline-required]
  it('quarantines ids whose status differs between the two baseline runs', () => {
    // claim: baseline-flaky
    expect(flakyIds([t('a', 'pass'), t('b', 'pass'), t('c', 'pass')], [t('a', 'pass'), t('b', 'fail'), t('d', 'pass')])).toEqual(['a.test.ts::b', 'a.test.ts::c', 'a.test.ts::d']);
  });

  // [claims: capabilities/security-and-remediation#verify-after-patch]
  it('selects claim-tagged tests of affected specs plus tests in importing files', () => {
    const reg = { 'app/spec': { specKey: 'spec', specHash: 'h', files: { 'src/app.ts': { hash: 'x', lastChecked: '', lastVerdict: 'no-drift' as const } } } };
    const specs = specsForFiles(reg, ['src/app.ts']);
    expect([...specs]).toEqual(['spec']);
    const sel = selectTests([t('one', 'pass', 'x.test.ts', ['spec#c1']), t('two', 'pass', 'imp.test.ts'), t('three', 'pass', 'other.test.ts', ['zzz#c'])], ['imp.test.ts'], specs);
    expect(sel).toMatchObject({ claimTagged: 1, importing: 1, files: ['imp.test.ts', 'x.test.ts'] });
    expect(sel.ids).toHaveLength(2);
  });

  it('matches imports per ecosystem', () => {
    expect(importPattern({ ecosystem: 'npm', package: 'lodash' }).test("import _ from 'lodash/fp'")).toBe(true);
    expect(importPattern({ ecosystem: 'npm', package: 'lodash' }).test("import x from 'lodash-es'")).toBe(false);
    expect(importPattern({ ecosystem: 'PyPI', package: 'django' }).test('from django.db import models')).toBe(true);
    expect(importPattern({ ecosystem: 'Go', package: 'golang.org/x/net' }).test('import "golang.org/x/net/http2"')).toBe(true);
    expect(importPattern({ ecosystem: 'crates.io', package: 'serde-json' }).test('use serde_json::Value;')).toBe(true);
  });

  // [claims: capabilities/security-and-remediation#pr-modes-no-merge]
  it('ship stages only the scope, commits, and uses --draft for non-PRESERVED verdicts; no merge call exists', () => {
    // claim: scoped-commit
    const { dir, git } = repo();
    git('checkout', '-q', '-b', 'specguard/remediate/t');
    writeFileSync(path.join(dir, 'package.json'), '{"x":1}\n');
    writeFileSync(path.join(dir, 'src/b.ts'), 'stray\n');
    const calls: string[][] = [];
    const gh = (args: string[]) => { calls.push(args); return { stdout: 'https://x/pr/9\n', stderr: '', status: 0 }; };
    const remote = tmp();
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git('remote', 'add', 'origin', remote);
    const res = ship({ git: realGit, gh, wtDir: dir, repoRoot: dir, branch: 'specguard/remediate/t', scope: { type: 'dependency', files: ['package.json'] }, commitMessage: 'fix: x', title: 't', bodyPath: path.join(tmp(), 'b.md'), body: 'body', verdict: 'CHANGED', pr: true });
    expect(res.staged).toEqual(['package.json']);
    expect(res.skippedPaths).toEqual(['src/b.ts']);
    expect(git('show', '--name-only', '--format=', 'HEAD')).toBe('package.json');
    expect(calls[0]).toContain('--draft');
    expect(calls.flat()).not.toContain('merge');
    expect(res.prUrl).toBe('https://x/pr/9');
    expect(spawnSync('git', ['branch', '--list'], { cwd: remote, encoding: 'utf8' }).stdout).toContain('specguard/remediate/t');
  });
});

describe('auto-merge gate inputs from a remediation run [auto-merge-gate]', () => {
  const hash = (c: string) => c.repeat(64).slice(0, 64);
  const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({ id: 'e1', date: '2026-12-01', kind: 'approval', method: 'command', author: 'wes', affects: [], file: '/x', body: '', ...over });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-finding-gone]
  it('supplies finding-gone from a complete re-detection and nothing when it did not run', () => {
    const remaining = [adv({ id: 'GHSA-9' })];
    expect(findingGoneFrom({ advisories: remaining, complete: true, sources: ['npm-audit'] }, 'c0ffee')).toEqual({ scannedHead: 'c0ffee', remaining: ['GHSA-9'], scannedSources: ['npm-audit'] });
    expect(findingGoneFrom({ advisories: [], complete: true }, 'c0ffee')).toEqual({ scannedHead: 'c0ffee', remaining: [], scannedSources: [] });
    expect(scannedSources(['go-audit', 'poetry-audit', 'osv-scanner']).sort()).toEqual(['go-audit', 'govulncheck', 'osv-scanner', 'pip-audit', 'poetry-audit']);
    expect(sourcesOfAdvisories([adv({ source: 'osv-scanner,npm-audit' }), adv({ source: 'npm-audit' })]).sort()).toEqual(['npm-audit', 'osv-scanner']);
    expect(findingGoneFrom({ advisories: [], complete: false }, 'c0ffee')).toBeUndefined();
    expect(findingGoneFrom(undefined, 'c0ffee')).toBeUndefined();
  });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-intent]
  it('counts a claim approved only at its current hash by a kind: approval entry', () => {
    const a = 'capabilities/a#one';
    const b = 'capabilities/a#two';
    const hashes: Record<string, string> = { [a]: hash('a'), [b]: hash('b') };
    const currentHash = (ref: string) => hashes[ref];
    const approval = entry({ approves: [formatApproved(a, hash('a')), formatApproved(b, hash('c'))] });
    expect(intentApprovedFrom([a, b], currentHash, [approval])).toEqual({ claims: [a, b], unapproved: [b] }); // b was reworded since
    // an agent's own history entry never approves anything
    const agent = entry({ kind: 'prompt', method: undefined, approves: [formatApproved(b, hash('b'))] });
    expect(intentApprovedFrom([a, b], currentHash, [approval, agent]).unapproved).toEqual([b]);
    expect(intentApprovedFrom([a], currentHash, [approval])).toEqual({ claims: [a], unapproved: [] });
    expect(intentApprovedFrom([], currentHash, [approval])).toEqual({ claims: [], unapproved: [] });
    expect(intentApprovedFrom(['capabilities/gone#x'], currentHash, [approval]).unapproved).toEqual(['capabilities/gone#x']);
  });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-lockfiles]
  it('reads lockfile and manifest text before and after the shipped commit', () => {
    const { dir, git } = repo();
    writeFileSync(path.join(dir, 'package-lock.json'), '{"before":1}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'lock');
    writeFileSync(path.join(dir, 'package-lock.json'), '{"after":2}\n');
    writeFileSync(path.join(dir, 'package.json'), '{"x":1}\n');
    git('commit', '-q', '-am', 'bump');
    const commit = git('rev-parse', 'HEAD');
    const base = git('rev-parse', 'HEAD^');
    const files = ['package.json', 'package-lock.json'];
    expect(lockfilesFromDiff(realGit, dir, base, commit, files)).toEqual([{ file: 'package-lock.json', before: '{"before":1}\n', after: '{"after":2}\n' }]);
    expect(manifestsFromDiff(realGit, dir, base, commit, files)).toEqual([{ file: 'package.json', before: '{}\n', after: '{"x":1}\n' }]);
    // a changed file whose text cannot be read supplies nothing, so the gate refuses
    const unread = lockfilesFromDiff(realGit, dir, base, commit, [...files, 'go.sum']);
    expect(unread).toBeUndefined();
    expect(autoMergeDecision({ ...gateOk, lockfiles: unread }).failed.join()).toMatch(/lockfiles not supplied/);
    // the baseline is the base commit, not the shipped commit's parent
    expect(lockfilesFromDiff(realGit, dir, commit, commit, files)?.[0]?.before).toBe('{"after":2}\n');
    // a JVM manifest has no lockfile here, so the input is absent
    expect(lockfilesFromDiff(realGit, dir, base, commit, ['pom.xml'])).toBeUndefined();
  });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-lockfiles]
  it('reads the trust rung, approvals and base commit from origin/<base>, never the working tree, and notes where the worktree started', () => {
    const { dir, git } = repo();
    const remote = tmp();
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git('remote', 'add', 'origin', remote);
    mkdirSync(path.join(dir, '.specguard'));
    mkdirSync(path.join(dir, 'specs/history'), { recursive: true });
    writeFileSync(path.join(dir, '.specguard/config.json'), JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch' } } }));
    writeFileSync(path.join(dir, 'specs/history/2026-12-01-approve.md'), '---\nid: 2026-12-01-approve\ndate: 2026-12-01\nkind: approval\nmethod: pr\napproves:\n  - capabilities/a#one@' + 'a'.repeat(16) + '\n---\nbody\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'cfg');
    git('push', '-q', 'origin', 'main:main');
    git('fetch', '-q', 'origin');
    const base = git('rev-parse', 'origin/main');
    // the working tree is edited (rung raised, a forged approval added) but nothing of that is committed
    writeFileSync(path.join(dir, '.specguard/config.json'), JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'minor' } } }));
    writeFileSync(path.join(dir, 'specs/history/2026-12-02-forged.md'), '---\nid: 2026-12-02-forged\ndate: 2026-12-02\nkind: approval\nmethod: command\napproves:\n  - capabilities/a#two@' + 'b'.repeat(16) + '\n---\nx\n');
    git('checkout', '-q', '-b', 'fix');
    writeFileSync(path.join(dir, 'package-lock.json'), '{"x":1}\n');
    git('commit', '-q', '-m', 'fix', '--', 'package-lock.json');
    const commit = git('rev-parse', 'HEAD');
    const facts = baseFactsFrom(realGit, dir, dir, '', { ...cfg, rootDir: dir } as SpecGuardConfig, 'main', commit);
    expect(facts?.baseCommit).toBe(base);
    expect(facts?.startedFrom).toBe(base);
    expect(facts?.trustRung).toBe('patch');
    expect(facts?.history?.map((e) => e.id)).toEqual(['2026-12-01-approve']);
    // unpushed local commit under the fix: the start is no longer the base commit
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\n');
    git('commit', '-q', '-am', 'local');
    writeFileSync(path.join(dir, 'package-lock.json'), '{"x":2}\n');
    git('commit', '-q', '-am', 'fix2');
    const facts2 = baseFactsFrom(realGit, dir, dir, '', { ...cfg, rootDir: dir } as SpecGuardConfig, 'main', git('rev-parse', 'HEAD'));
    expect(facts2?.startedFrom).not.toBe(facts2?.baseCommit);
    expect(autoMergeDecision({ ...gateOk, baseCommit: facts2?.baseCommit, startedFrom: facts2?.startedFrom }).failed.join()).toMatch(/unpushed local commits/);
    // no origin/<base> at all: nothing is supplied
    expect(baseFactsFrom(realGit, dir, dir, '', { ...cfg, rootDir: dir } as SpecGuardConfig, 'nope', commit)).toBeUndefined();
  });
});

describe('base facts refuse what the base commit does not vouch for [auto-merge-gate]', () => {
  const cfgOf = (dir: string) => ({ ...cfg, rootDir: dir }) as SpecGuardConfig;
  const mk = (committedConfig: string | undefined) => {
    const { dir, git } = repo();
    const remote = tmp();
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git('remote', 'add', 'origin', remote);
    mkdirSync(path.join(dir, '.specguard'));
    if (committedConfig !== undefined) writeFileSync(path.join(dir, '.specguard/config.json'), committedConfig);
    else writeFileSync(path.join(dir, '.specguard/keep'), 'x');
    git('add', '-A');
    git('commit', '-q', '-m', 'cfg');
    git('push', '-q', 'origin', 'main:main');
    git('fetch', '-q', 'origin');
    git('checkout', '-q', '-b', 'fix');
    writeFileSync(path.join(dir, 'package-lock.json'), '{"x":1}\n');
    git('commit', '-q', '-am', 'fix');
    return { dir, git, remote, commit: git('rev-parse', 'HEAD') };
  };
  // What index.ts feeds the policy.
  const decide = (f: ReturnType<typeof baseFactsFrom>) =>
    autoMergeDecision({ ...gateOk, configEnabled: f?.autoMerge.enabled === true, denyPackages: f?.autoMerge.denyPackages, allowMinor: f?.autoMerge.allowMinor, baseCommit: f?.baseCommit, startedFrom: f?.startedFrom, trustRung: f?.trustRung, intentApproved: f?.history ? gateOk.intentApproved : undefined });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-lockfiles]
  it('takes enabled, the deny list and allowMinor from the base commit, so a local edit cannot change them', () => {
    const { dir, commit } = mk(JSON.stringify({ remediate: { autoMerge: { enabled: false, trustRung: 'patch', denyPackages: ['lodash'], allowMinor: false } } }));
    writeFileSync(path.join(dir, '.specguard/config.json'), JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch', denyPackages: [] } } })); // local edit
    const f = baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), 'main', commit);
    expect(f?.autoMerge).toEqual({ enabled: false, denyPackages: ['lodash'], allowMinor: false });
    expect(decide(f).failed.join()).toMatch(/not enabled/);
    expect(decide(f).failed.join()).toMatch(/lodash is on remediate.autoMerge.denyPackages/);
  });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-lockfiles]
  it('reads a missing block, a missing config, bad JSON and a mistyped field as disabled', () => {
    for (const text of [JSON.stringify({ remediate: {} }), undefined, '{bad', JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch', denyPackages: 'lodash' } } }), JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch', allowMinor: 'yes' } } })]) {
      const { dir, commit } = mk(text);
      const f = baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), 'main', commit);
      expect(f?.autoMerge.enabled, String(text)).toBe(false);
      expect(decide(f).eligible, String(text)).toBe(false);
    }
    const { dir, commit } = mk(JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch' } } }));
    expect(decide(baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), 'main', commit)).failed.join()).not.toMatch(/not enabled|trust rung/);
  });

  // [claims: capabilities/auto-merge-gate#remediate-supplies-lockfiles]
  it('refuses when the history cannot be listed from the base commit', () => {
    const { dir, commit } = mk(JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch' } } }));
    const failingTree = ((args: string[], cwd: string) => (args[0] === 'ls-tree' ? { stdout: '', stderr: 'boom', status: 1 } : realGit(args, cwd))) as typeof realGit;
    const f = baseFactsFrom(failingTree, dir, dir, '', cfgOf(dir), 'main', commit);
    expect(f?.history).toBeUndefined();
    expect(decide(f).failed.join()).toMatch(/intentApproved not supplied/);
  });

  // [claims: capabilities/auto-merge-gate#base-commit-start]
  it('refuses a stale origin/<base>, an unreachable origin and an invalid base name', () => {
    const { dir, git, remote, commit } = mk(JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch' } } }));
    expect(baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), 'main', commit)).toBeDefined();
    // someone pushes to main from elsewhere: the tracking ref here is stale
    const other = tmp();
    spawnSync('git', ['clone', '-q', remote, other]);
    const og = (...a: string[]) => spawnSync('git', a, { cwd: other, encoding: 'utf8' });
    og('config', 'user.email', 'a@b.c');
    og('config', 'user.name', 'n');
    writeFileSync(path.join(other, 'x.txt'), 'x');
    og('add', '-A');
    og('commit', '-q', '-m', 'moved');
    og('push', '-q', 'origin', 'HEAD:main');
    expect(baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), 'main', commit)).toBeUndefined();
    expect(decide(undefined).eligible).toBe(false);
    git('remote', 'set-url', 'origin', path.join(tmp(), 'gone'));
    expect(baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), 'main', commit)).toBeUndefined();
    for (const bad of ['', '-x', 'a..b', 'x y', '@{-1}']) expect(baseFactsFrom(realGit, dir, dir, '', cfgOf(dir), bad, commit), bad).toBeUndefined();
  });
  // [claims: capabilities/auto-merge-gate#base-commit-start]
  it('reads the origin ref from the second ls-remote column exactly, never a decoy', () => {
    const { dir, commit } = mk(JSON.stringify({ remediate: { autoMerge: { enabled: true, trustRung: 'patch' } } }));
    const sha = spawnSync('git', ['rev-parse', 'origin/main'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
    const withLs = (out: string) => ((args: string[], cwd: string) => (args[0] === 'ls-remote' ? { stdout: out, stderr: '', status: 0 } : realGit(args, cwd))) as typeof realGit;
    const run = (out: string) => baseFactsFrom(withLs(out), dir, dir, '', cfgOf(dir), 'main', commit);
    expect(run(`${sha}\trefs/heads/main\n`)).toBeDefined();
    expect(run(`${sha}\trefs/heads/x/main\n`)).toBeUndefined(); // a decoy with the right commit
    expect(run(`${sha}\trefs/heads/refs/heads/main\n`)).toBeUndefined();
    expect(run(`${'0'.repeat(40)}\trefs/heads/main\n${sha}\trefs/heads/main\n`)).toBeUndefined(); // two answers
    expect(run(`${sha} refs/heads/main extra\n`)).toBeUndefined();
    expect(run('')).toBeUndefined();
  });
});

describe('every gh call names the repository of origin [auto-merge-gate]', () => {
  // [claims: capabilities/auto-merge-gate#base-commit-start]
  it('passes --repo for origin to gh pr create, and refuses an origin it cannot read', () => {
    expect(repoFromUrl('git@github.com:me/app.git')).toBe('me/app');
    expect(repoFromUrl('https://github.com/me/app')).toBe('me/app');
    expect(repoFromUrl('git@github.com-alias:me/app.git')).toBe('me/app');
    expect(repoFromUrl('app')).toBeUndefined();
    const { dir, git } = repo();
    git('checkout', '-q', '-b', 'specguard/remediate/fork');
    writeFileSync(path.join(dir, 'package.json'), '{"x":2}\n');
    // a fork checkout: origin is the fork, and gh's own default repository would be somewhere else (upstream)
    const forkGit = (url: string) => ((args: string[], cwd: string) => (args[0] === 'remote' && args[1] === 'get-url' ? { stdout: url + '\n', stderr: '', status: 0 } : args[0] === 'push' ? { stdout: '', stderr: '', status: 0 } : realGit(args, cwd))) as typeof realGit;
    const calls: string[][] = [];
    const gh = (args: string[]) => { calls.push(args); return { stdout: 'https://github.com/me/app/pull/9\n', stderr: '', status: 0 }; };
    const args = (g: typeof realGit) => ({ git: g, gh, wtDir: dir, repoRoot: dir, branch: 'specguard/remediate/fork', scope: { type: 'dependency' as const, files: ['package.json'] }, commitMessage: 'fix: x', title: 't', bodyPath: path.join(tmp(), 'b.md'), body: 'b', verdict: 'PRESERVED' as const, pr: true });
    expect(originRepo(forkGit('git@github.com:me/app.git'), dir)).toBe('me/app');
    const res = ship(args(forkGit('git@github.com:me/app.git')));
    expect(res.repo).toBe('me/app');
    expect(calls[0]).toEqual(expect.arrayContaining(['--repo', 'me/app']));
    // an origin URL that is not owner/repo: nothing is opened
    writeFileSync(path.join(dir, 'package.json'), '{"x":3}\n');
    calls.length = 0;
    expect(() => ship(args(forkGit('nonsense')))).toThrow(/owner\/repo/);
    expect(calls).toEqual([]);
  });
});

const gateOk = {
  configEnabled: true, flag: true, changeType: 'dependency', changedFiles: ['package-lock.json'],
  candidate: { package: 'lodash', fromVersion: '1.0.0', toVersion: '1.0.1', bump: 'patch', advisoryIds: ['GHSA-1'], advisorySources: ['npm-audit'] },
  findingGone: { scannedHead: 'a', remaining: [], scannedSources: ['npm-audit'] }, shippedHead: 'a', baseCommit: 'b', startedFrom: 'b',
  intentApproved: { claims: ['x#y'], unapproved: [] }, lockfiles: [{ file: 'package-lock.json', before: '{"lockfileVersion":3,"packages":{"":{}}}', after: '{"lockfileVersion":3,"packages":{"":{}}}' }],
  manifests: [], trustRung: 'patch', verdict: 'PRESERVED', verdictReasons: [], selectedTests: 1, layersNotReproven: [], risk: 'low', breaking: false,
} as AutoMergeInput;
