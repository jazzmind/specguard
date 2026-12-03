/**
 * Fixes from the first end-to-end harness run (clone, init, scan, triage, fix per item with the agent fixer).
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/llm.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm.js')>();
  return { ...actual, llmGenerateObject: vi.fn(), resolveTargets: vi.fn(() => [{ provider: 'anthropic', model: 'fast-m' }]) };
});

import { loadConfig } from '../../src/core/config.js';
import { categorize } from '../../src/core/finding-taxonomy.js';
import { labelHeaders } from '../../src/core/gateway-labels.js';
import * as llm from '../../src/core/llm.js';
import { RemediateExit } from '../../src/core/exit-codes.js';
import type { PlanItem, RemediationPlan } from '../../src/core/remediation-schema.js';
import { resolveSemgrepConfigs, SemgrepConfigError } from '../../src/core/semgrep-config.js';
import type { SpecGuardConfig } from '../../src/core/types.js';
import { claudeCodeEnv } from '../../src/pipelines/remediate/claude-code-fix.js';
import { detect } from '../../src/pipelines/remediate/detect.js';
import { dirtyEntries, realGit } from '../../src/pipelines/remediate/git.js';
import { itemLabels, runRemediate } from '../../src/pipelines/remediate/index.js';
import { scanCode } from '../../src/pipelines/remediate/rescan.js';
import { sastBranch } from '../../src/pipelines/remediate/plan.js';
import type { RemediateDeps } from '../../src/pipelines/remediate/types.js';
import { sast } from '../../src/pipelines/security.js';
import { runSecurityFix } from '../../src/pipelines/security-fix.js';
import { loadPlanRef, readPlan, runPlanDiff, writePlan } from '../../src/pipelines/security-plan.js';
import { runSecurityTriage } from '../../src/pipelines/security-triage.js';
import { makeFixture } from '../fixtures/remediate/make-project.js';
import { makeV2Repo } from '../helpers/v2-repo.js';

const CLAIM = 'capabilities/security-and-remediation';
const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), 'sg-hbugs-'));
const mockedObject = llm.llmGenerateObject as unknown as ReturnType<typeof vi.fn>;

const codeItem = (id: string, line: number, over: Partial<PlanItem> = {}): PlanItem => ({
  id,
  title: `js.rule in src/app.mjs`,
  severity: 'high',
  type: 'code',
  change: 'code',
  summary: 'fix the finding',
  findings: [{ id: `js.rule@src/app.mjs:${line}`, detector: 'semgrep', ruleId: 'js.rule', message: 'm', file: 'src/app.mjs', line, category: categorize({ detector: 'semgrep', ruleId: 'js.rule' }) }],
  category: categorize({ detector: 'semgrep', ruleId: 'js.rule' }),
  claims: [],
  files: ['src/app.mjs'],
  verify: { scope: 'listed', claims: [] },
  status: 'open',
  statusHistory: [],
  fingerprint: `fp-${id}`,
  ...over,
});
const plan = (items: PlanItem[], id = 'scan-h'): RemediationPlan => ({ version: 1, id, createdAt: '2026-12-03T00:00:00Z', tool: { name: 'specguard' }, items });
const secretsRule = 'generic.secrets.security.detected-generic-secret';
const secretCode = (id: string, file = 'src/secrets.mjs'): PlanItem =>
  codeItem(id, 3, {
    findings: [{ id: `${secretsRule}@${file}:3`, detector: 'semgrep', ruleId: secretsRule, message: 'hardcoded credential', file, line: 3, category: categorize({ detector: 'semgrep', ruleId: secretsRule }) }],
    category: categorize({ detector: 'semgrep', ruleId: secretsRule }),
    files: [file],
  });

describe('security fix leaves its own state out of the clean-tree check [own-state-clean]', () => {
  // [claims: capabilities/security-and-remediation#own-state-clean]
  it('ignores plans, evidence and usage under .specguard but still blocks on real source changes', () => {
    const dir = tmp();
    const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'a@b.c');
    git('config', 'user.name', 'n');
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'i');
    for (const f of ['.specguard/security/plans/scan-1.json', '.specguard/security/scan.sarif', '.specguard/evidence/r1/x.txt', '.specguard/llm-usage.json', '.specguard/remediation/r1.json']) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), '{}\n');
    }
    expect(dirtyEntries(realGit, dir)).toEqual([]);
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\n');
    expect(dirtyEntries(realGit, dir)).toEqual(['src/a.ts']);
    writeFileSync(path.join(dir, 'notes.txt'), 'wip');
    expect(dirtyEntries(realGit, dir).sort()).toEqual(['notes.txt', 'src/a.ts']);
  });
});

describe('operator run label wins [run-label]', () => {
  afterEach(() => {
    delete process.env.SPECGUARD_RUN_ID;
    delete process.env.SPECGUARD_LLM_LABELS;
  });

  // [claims: capabilities/security-and-remediation#run-label]
  it('puts the operator run on x-specguard-run and the internal id on x-specguard-remediation (agent env headers)', () => {
    const env = claudeCodeEnv({ baseUrl: 'https://gw.example.com' }, '/tmp/h', {
      env: { SPECGUARD_LLM_LABELS: 'run=harness-7;repo=r' },
      labels: { run: 'rem-2026-12-03', remediation: 'rem-2026-12-03', item: 'i1' },
    });
    const headers = env.ANTHROPIC_CUSTOM_HEADERS.split('\n');
    expect(headers).toContain('x-specguard-run: harness-7');
    expect(headers).toContain('x-specguard-remediation: rem-2026-12-03');
    expect(headers).toContain('x-specguard-repo: r');
  });

  // [claims: capabilities/security-and-remediation#run-label]
  it('itemLabels (the labels of every model call in a fix) follow the same rule', () => {
    const item = { branch: 'specguard/remediate/x', advisories: [{ id: 'GHSA-1', severity: 'high' }] } as unknown as Parameters<typeof itemLabels>[0];
    expect(itemLabels(item, 'rem-1')).toMatchObject({ run: 'rem-1', remediation: 'rem-1' });
    process.env.SPECGUARD_RUN_ID = 'harness-9';
    const l = itemLabels(item, 'rem-1');
    expect(l).toMatchObject({ run: 'harness-9', remediation: 'rem-1' });
    expect(labelHeaders(l)).toMatchObject({ 'x-specguard-run': 'harness-9', 'x-specguard-remediation': 'rem-1' });
  });
});

describe('--item narrows security fix to that item [item-narrows]', () => {
  // [claims: capabilities/security-and-remediation#item-narrows, capabilities/security-and-remediation#own-state-clean]
  it('with two items, only the selected one is planned, branched and fixed; the plan is not in the way of the clean check', async () => {
    const fx = makeFixture('safe');
    const config = await loadConfig(fx.dir);
    config.remediate = { ...config.remediate, semgrep: true };
    await writePlan(config, plan([codeItem('line-10', 10), codeItem('line-20', 20)]));
    // the plan is untracked and not git-ignored: exactly what a fresh clone plus `security scan` leaves
    expect(fx.git('status', '--porcelain', '--untracked-files=all')).toContain('.specguard/security/plans/');
    const inner = fx.deps.run!;
    const run: NonNullable<typeof fx.deps.run> = async (cmd, args, o) => {
      if (cmd === 'npm' && args[0] === 'audit') return { stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), stderr: '', status: 0 };
      return inner(cmd, args, o);
    };
    const issue = (line: number) => ({ kind: 'sast' as const, ruleId: 'js.rule', path: 'src/app.mjs', line, message: 'm', severity: 'high' as const });
    const res = await runSecurityFix(config, { item: 'line-20', noLlm: true }, {
      ...fx.deps,
      run,
      sast: async () => ({ ok: true, findings: [10, 20].map((line) => ({ ruleId: 'js.rule', path: 'src/app.mjs', line, message: 'm', severity: 'ERROR' })) }),
      codeFix: async (found, content) => `${content}// fixed at ${found.line}\n`,
    });
    expect(res.messages.join('\n')).not.toMatch(/not clean/);
    expect(fx.git('branch', '--list', sastBranch('specguard/remediate/', issue(20)))).not.toBe('');
    expect(fx.git('branch', '--list', sastBranch('specguard/remediate/', issue(10)))).toBe('');
    const stored = readPlan(config, 'scan-h')!;
    expect(stored.items.find((i) => i.id === 'line-10')!.status).toBe('open');
    expect(stored.items.find((i) => i.id === 'line-20')!.status).not.toBe('open');
  }, 300_000);

  // [claims: capabilities/security-and-remediation#item-narrows]
  it('passes only the selected item\'s remediation ids to the executor', async () => {
    const repo = makeV2Repo();
    const config = await loadConfig(repo.dir);
    await writePlan(config, plan([codeItem('line-10', 10), codeItem('line-20', 20)]));
    const calls: Array<readonly string[] | undefined> = [];
    await runSecurityFix(config, { item: 'line-10', dryRun: true }, {}, async (_c, opts) => {
      calls.push(opts.onlyIds);
      return { messages: [], exitCode: 0, report: undefined } as never;
    });
    expect(calls).toEqual([['semgrep:js.rule@src/app.mjs:10']]);
  });
});

describe('secrets are never auto-fixed, by category [secrets-category]', () => {
  beforeEach(() => mockedObject.mockReset());

  // [claims: capabilities/security-and-remediation#secrets-category]
  it('triage skips a code item whose class is secrets and never asks the model', async () => {
    const repo = makeV2Repo();
    const config = await loadConfig(repo.dir);
    config.llm = { ...config.llm, provider: 'anthropic' };
    await writePlan(config, plan([secretCode('sec-s')]));
    const r = await runSecurityTriage(config, {});
    expect(mockedObject).not.toHaveBeenCalled();
    expect(r.skipped).toBe(1);
    expect(r.messages.join('\n')).toMatch(/never auto-fixed/);
    expect(readPlan(config, 'scan-h')!.items[0].status).toBe('open');
  });

  // [claims: capabilities/security-and-remediation#secrets-category]
  it('security fix refuses a secrets-class code item even when triage had marked it fixable, and code on a gitleaks file', async () => {
    const repo = makeV2Repo();
    const config = await loadConfig(fx());
    function fx(): string {
      return repo.dir;
    }
    const triaged = { verdict: 'true-positive' as const, fixable: true, confidence: 0.9, rationale: 'x', model: 'm', at: '2026-12-03T00:00:00Z' };
    const onSecretFile = codeItem('line-5', 5, { findings: [{ id: 'r@src/secrets.mjs:5', detector: 'semgrep', ruleId: 'js.rule', message: 'm', file: 'src/secrets.mjs', line: 5 }], files: ['src/secrets.mjs'], triage: triaged });
    const gitleaks: PlanItem = codeItem('sec-g', 1, { type: 'secret', change: 'config', findings: [{ id: 'aws@src/secrets.mjs:1', detector: 'gitleaks', ruleId: 'aws', message: 'Secret detected', file: 'src/secrets.mjs', line: 1 }], category: categorize({ detector: 'gitleaks' }), files: ['src/secrets.mjs'] });
    await writePlan(config, plan([{ ...secretCode('sec-s'), triage: triaged }, onSecretFile, gitleaks]));
    let called = false;
    const r = await runSecurityFix(config, { triaged: true, dryRun: true }, {}, async () => {
      called = true;
      return { messages: [], exitCode: 0 } as never;
    });
    expect(called).toBe(false);
    expect(r.skipped).toBe(3);
    const text = r.messages.join('\n');
    expect(text).toMatch(/sec-s: .*never patched/);
    expect(text).toMatch(/line-5: the file also holds a secret finding/);
  });

  // [claims: capabilities/security-and-remediation#secrets-category]
  it('remediate itself refuses a secrets-rule finding and any code finding in a file gitleaks flagged', async () => {
    const fx2 = makeFixture('safe');
    const config = await fx2.config();
    config.remediate = { ...config.remediate, semgrep: true, gitleaks: true };
    const inner = fx2.deps.run!;
    const run: NonNullable<typeof fx2.deps.run> = async (cmd, args, o) => {
      if (cmd === 'npm' && args[0] === 'audit') return { stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), stderr: '', status: 0 };
      if (cmd === 'gitleaks') {
        const rp = args[args.indexOf('--report-path') + 1];
        writeFileSync(rp, JSON.stringify([{ RuleID: 'aws', Description: 'key', File: 'src/app.mjs', StartLine: 1 }]));
        return { stdout: '', stderr: '', status: 0 };
      }
      return inner(cmd, args, o);
    };
    let fixed = 0;
    const res = await runRemediate(config, { runId: 'sec-run', noLlm: true }, {
      ...fx2.deps,
      run,
      sast: async () => ({
        ok: true,
        findings: [
          { ruleId: secretsRule, path: 'src/other.mjs', line: 1, message: 'm', severity: 'ERROR' },
          { ruleId: 'js.rule', path: 'src/app.mjs', line: 2, message: 'm', severity: 'ERROR' },
        ],
      }),
      codeFix: async () => {
        fixed += 1;
        return null;
      },
    });
    const text = res.messages.join('\n');
    expect(fixed, text).toBe(0);
    expect(text).toMatch(/a secret finding is never auto-fixed/);
    expect(text).toMatch(/the file also holds a secret finding/);
    expect(fx2.git('branch', '--list')).toBe('* main');
    expect(res.exitCode).not.toBe(RemediateExit.Preserved);
  }, 120_000);
});

describe('Semgrep rule sets are configurable and shared by scan and re-scan [semgrep-configs]', () => {
  const cfg = (security?: { semgrep?: { configs?: string[] } }, resolvedVia?: SpecGuardConfig['resolvedVia']) => ({ security, resolvedVia }) as Parameters<typeof resolveSemgrepConfigs>[0];
  afterEach(() => {
    delete process.env.SPECGUARD_SEMGREP_CONFIGS;
    vi.restoreAllMocks();
  });

  // [claims: capabilities/security-and-remediation#semgrep-configs]
  it('defaults to auto, takes registry ids from the config, and lets the real environment override', () => {
    const root = tmp();
    expect(resolveSemgrepConfigs(cfg(), root)).toEqual([{ kind: 'registry', value: 'auto' }]);
    expect(resolveSemgrepConfigs(cfg({ semgrep: { configs: ['p/owasp-top-ten', 'r/python.lang'] } }), root).map((e) => e.value)).toEqual(['p/owasp-top-ten', 'r/python.lang']);
    process.env.SPECGUARD_SEMGREP_CONFIGS = 'p/ci, p/secrets';
    expect(resolveSemgrepConfigs(cfg({ semgrep: { configs: ['auto'] } }), root).map((e) => e.value)).toEqual(['p/ci', 'p/secrets']);
    delete process.env.SPECGUARD_SEMGREP_CONFIGS;
    expect(() => resolveSemgrepConfigs(cfg({ semgrep: { configs: ['https://evil.example/rules'] } }), root)).toThrow(SemgrepConfigError);
  });

  // [claims: capabilities/security-and-remediation#semgrep-configs]
  it('confines local rule paths of an in-repository config to the repository, with no symlink', () => {
    const root = tmp();
    const outside = tmp();
    writeFileSync(path.join(outside, 'r.yml'), 'rules: []\n');
    mkdirSync(path.join(root, 'rules'));
    writeFileSync(path.join(root, 'rules/mine.yml'), 'rules: []\n');
    symlinkSync(outside, path.join(root, 'rules/link'));
    symlinkSync(path.join(outside, 'r.yml'), path.join(root, 'sneaky.yml'));
    const one = (p: string) => () => resolveSemgrepConfigs(cfg({ semgrep: { configs: [p] } }), root);
    expect(one('rules/mine.yml')()).toEqual([{ kind: 'local', value: 'rules/mine.yml', host: path.join(root, 'rules/mine.yml') }]);
    expect(one('rules')()[0].kind).toBe('local');
    expect(one(path.join(outside, 'r.yml'))).toThrow(/outside the repository/);
    expect(one('../x.yml')).toThrow(/outside the repository/);
    expect(one('sneaky.yml')).toThrow(/symbolic link/);
    expect(one('rules/link/r.yml')).toThrow(/symbolic link/);
    expect(one('rules/missing.yml')).toThrow(/does not exist/);
    // the operator's own environment may name any path
    process.env.SPECGUARD_SEMGREP_CONFIGS = path.join(outside, 'r.yml');
    expect(one('rules/mine.yml')()[0]).toMatchObject({ kind: 'local', host: path.join(outside, 'r.yml') });
  });

  // [claims: capabilities/security-and-remediation#semgrep-configs]
  it('the initial scan and the re-scan of a fix run Semgrep with the same configs', async () => {
    const repo = makeV2Repo();
    mkdirSync(path.join(repo.dir, 'rules'));
    writeFileSync(path.join(repo.dir, 'rules/mine.yml'), 'rules: []\n');
    const config = await loadConfig(repo.dir);
    config.security = { semgrep: { configs: ['p/owasp-top-ten', 'rules/mine.yml'] } };
    const seen: unknown[] = [];
    vi.spyOn(sast, 'run').mockImplementation(async (_d, _r, opts) => {
      seen.push(opts?.configs);
      return { ok: true, findings: [] };
    });
    const deps = { run: async () => ({ stdout: '', stderr: '', status: 0, error: 'ENOENT' }), now: () => new Date() } as unknown as RemediateDeps;
    await detect(config, repo.dir, deps, { threshold: 'high', useOsv: false, useGitleaks: false });
    const patched = tmp();
    await scanCode(config, patched, deps, 'high');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(seen[1]);
    expect((seen[0] as Array<{ value: string }>).map((e) => e.value)).toEqual(['p/owasp-top-ten', 'rules/mine.yml']);
  });
});

describe('security plan diff accepts plan files [plan-diff-files]', () => {
  // [claims: capabilities/security-and-remediation#plan-diff-files]
  it('reads a .json file (absolute or relative), validates it, and still takes ids', async () => {
    const repo = makeV2Repo();
    const config = await loadConfig(repo.dir);
    await writePlan(config, plan([codeItem('a', 1)], 'scan-a'));
    const dir = tmp();
    const fileB = path.join(dir, 'b.json');
    writeFileSync(fileB, JSON.stringify(plan([codeItem('a', 1), codeItem('b', 2, { findings: [{ id: 'x', detector: 'semgrep', ruleId: 'other.rule', message: 'm2', file: 'src/z.mjs' }], fingerprint: 'zz' })], 'scan-b')));
    const r = runPlanDiff(config, 'scan-a', fileB);
    expect(r.exitCode).toBe(0);
    expect(r.planDiff?.counts).toMatchObject({ added: 1, removed: 0, unchanged: 1 });
    const rel = path.relative(process.cwd(), fileB);
    expect(runPlanDiff(config, fileB, rel).planDiff?.counts.unchanged).toBe(2);

    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{"version":1}');
    const rb = runPlanDiff(config, 'scan-a', bad);
    expect(rb.exitCode).toBe(1);
    expect(rb.messages.join('\n')).toMatch(/is not a remediation plan/);
    const broken = path.join(dir, 'broken.json');
    writeFileSync(broken, 'not json');
    expect(loadPlanRef(config, broken).error).toMatch(/not valid JSON/);
    expect(runPlanDiff(config, 'scan-a', path.join(dir, 'missing.json')).messages.join('\n')).toMatch(/no plan/);
    expect(readFileSync(fileB, 'utf8')).toContain('scan-b');
  });
});

describe('triage exit code [triage-exit]', () => {
  beforeEach(() => mockedObject.mockReset());

  // [claims: capabilities/security-and-remediation#triage-exit]
  it('exits 0 when it completed with some items failed, and lists them', async () => {
    const repo = makeV2Repo();
    repo.write('src/app.mjs', 'x\n');
    const config = await loadConfig(repo.dir);
    config.llm = { ...config.llm, provider: 'anthropic' };
    await writePlan(config, plan([codeItem('a', 1), codeItem('b', 2)]));
    let n = 0;
    mockedObject.mockImplementation(() => {
      n += 1;
      if (n === 2) throw new Error('boom');
      return { verdict: 'false-positive', fixable: false, confidence: 0.9, rationale: 'r' };
    });
    const some = await runSecurityTriage(config, {});
    expect(some.exitCode).toBe(0);
    expect(some.failed).toBe(1);
    expect(some.messages.join('\n')).toMatch(/triage failed: boom/);
  });
});
