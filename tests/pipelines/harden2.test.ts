import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/adapters/docker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/adapters/docker.js')>();
  return { ...actual, runContainer: vi.fn(async () => ({ ok: true, stdout: '{"results":[]}', stderr: '', exitCode: 0 })) };
});
vi.mock('../../src/core/llm.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm.js')>();
  return { ...actual, llmGenerateObject: vi.fn(), resolveTargets: vi.fn(() => [{ provider: 'anthropic', model: 'fast-m' }]) };
});

import { runContainer } from '../../src/adapters/docker.js';
import { testRunnerSeam } from '../../src/adapters/test-runners.js';
import { createEcosystems, defaultRunner } from '../../src/core/ecosystems/index.js';
import { loadConfig } from '../../src/core/config.js';
import * as llm from '../../src/core/llm.js';
import { categorize } from '../../src/core/finding-taxonomy.js';
import { readPlanFile, trackedPlanStems } from '../../src/core/state/plan-store.js';
import { sanitizedEnv, runIsolatedSync, UNTRUSTED_NOTICE } from '../../src/core/untrusted-repo.js';
import type { PlanItem, RemediationPlan } from '../../src/core/remediation-schema.js';
import { sast } from '../../src/pipelines/security.js';
import { runSecurityTriage } from '../../src/pipelines/security-triage.js';
import { writePlan } from '../../src/pipelines/security-plan.js';
import { claudeCodeArgs, claudeCodeFixer, resetClaudeProbe } from '../../src/pipelines/remediate/claude-code-fix.js';
import { detectSecrets, GITLEAKS_CONFIG } from '../../src/pipelines/remediate/detect.js';
import { gitSafeArgs, realGit } from '../../src/pipelines/remediate/git.js';
import { assertSafeTarget, writeTargetNoFollow } from '../../src/pipelines/remediate/safe-path.js';
import { testJobs } from '../../src/pipelines/remediate/steps.js';
import { addedSuppressionMarkers } from '../../src/pipelines/remediate/suppression.js';
import type { SastIssue } from '../../src/pipelines/remediate/types.js';
import { makeV2Repo } from '../helpers/v2-repo.js';
import type { SpecGuardConfig } from '../../src/core/types.js';

const tmp = (): string => realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sg-h2p-')));
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const gitRepo = (): string => {
  const d = tmp();
  git(d, 'init', '-q');
  return d;
};

const untrustedOn = () => { process.env.SPECGUARD_UNTRUSTED_REPO = '1'; };
afterEach(() => { delete process.env.SPECGUARD_UNTRUSTED_REPO; });

describe('untrusted-repo mode runs repository code with less [untrusted-repo-mode]', () => {
  // [claims: capabilities/security-and-remediation#untrusted-repo-mode]
  it('the environment is an allowlist: no tokens, no SSH agent, a throwaway HOME, CI=1', () => {
    const base = { PATH: '/usr/bin:relative/bin:/x/node_modules/.bin', LANG: 'en_US.UTF-8', HOME: '/home/op', SSH_AUTH_SOCK: '/s', GITHUB_TOKEN: 'g', ANTHROPIC_API_KEY: 'a', NPM_TOKEN: 'n', AWS_SECRET_ACCESS_KEY: 's' } as NodeJS.ProcessEnv;
    const env = sanitizedEnv({ REPORT: 'x' }, ['KEEP_ME', 'SSH_AUTH_SOCK'], { ...base, KEEP_ME: 'k' });
    expect(Object.keys(env).sort()).toEqual(['CI', 'GIT_TERMINAL_PROMPT', 'HOME', 'KEEP_ME', 'LANG', 'PATH', 'REPORT', 'TMPDIR']);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).not.toBe('/home/op');
    expect(env).toMatchObject({ CI: '1', GIT_TERMINAL_PROMPT: '0', KEEP_ME: 'k' });
    expect(UNTRUSTED_NOTICE).toMatch(/container or VM/);
  });

  // [claims: capabilities/security-and-remediation#untrusted-repo-mode]
  it('the default runner and the test runner pass the allowlist and kill the process group after the step', async () => {
    process.env.SPECGUARD_TEST_LEAK = 'secret';
    process.env.GITHUB_TOKEN = 'ghp';
    try {
      untrustedOn();
      const dir = tmp();
      const res = await defaultRunner(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], { cwd: dir });
      const keys = JSON.parse(res.stdout) as string[];
      expect(keys).not.toContain('GITHUB_TOKEN');
      expect(keys).not.toContain('SPECGUARD_TEST_LEAK');
      expect(keys).toContain('CI');
      // a background child of the test command is gone when the step ends
      const pidFile = path.join(dir, 'pid');
      const out = testRunnerSeam.exec(`sleep 60 & echo $! > ${pidFile}; echo "$GITHUB_TOKEN-$CI"`, { cwd: dir, env: {}, timeoutMs: 20_000 });
      expect(out.output.trim()).toBe('-1');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 200));
      expect(() => process.kill(pid, 0)).toThrow();
      const timed = runIsolatedSync('sleep 30', { cwd: dir, env: sanitizedEnv(), timeoutMs: 300 });
      expect(timed).toMatchObject({ timedOut: true, exitCode: 124 });
    } finally {
      delete process.env.SPECGUARD_TEST_LEAK;
      delete process.env.GITHUB_TOKEN;
    }
  });

  // [claims: capabilities/security-and-remediation#untrusted-repo-mode]
  it('installs skip lifecycle scripts, and poetry, maven and gradle installs are refused', async () => {
    untrustedOn();
    const seen: Array<[string, string[]]> = [];
    const run = async (cmd: string, args: string[]) => { seen.push([cmd, args]); return { stdout: '', stderr: '', status: 0 }; };
    const dir = tmp();
    const by = Object.fromEntries(createEcosystems(run as never).map((e) => [e.id, e]));
    await by.npm!.install(dir);
    await by.pnpm!.install(dir);
    await by.pip!.install(dir);
    await by.uv!.install(dir);
    expect(seen.find(([c]) => c === 'npm')![1]).toContain('--ignore-scripts');
    expect(seen.find(([c]) => c === 'pnpm')![1]).toContain('--ignore-scripts');
    expect(seen.find(([c]) => c === 'pip')![1]).toContain('--only-binary=:all:');
    expect(seen.find(([c]) => c === 'uv')![1]).toContain('--no-build');
    for (const id of ['poetry', 'maven', 'gradle'] as const) {
      const before = seen.length;
      const r = await by[id]!.install(dir);
      expect(r.ok, id).toBe(false);
      expect(r.output).toMatch(/refused in untrusted-repo mode/);
      expect(seen.length).toBe(before);
    }
    delete process.env.SPECGUARD_UNTRUSTED_REPO;
    seen.length = 0;
    await by.npm!.install(dir);
    expect(seen[0]![1]).not.toContain('--ignore-scripts');
  });

  // [claims: capabilities/security-and-remediation#untrusted-repo-mode]
  it("test.passEnv and test.image from the repository's own config are dropped; a trusted config keeps them", async () => {
    const repo = makeV2Repo({ apps: [{ name: 'app', repo: '.', specDir: 'specs', sources: {}, framework: 'vitest', testOutput: 'test/', test: { command: 'true', reporter: 'vitest', passEnv: ['TOKEN_X'], image: 'img:1' } }] });
    const config = await loadConfig(repo.dir);
    const before = await testJobs(config, repo.dir, {});
    expect(before.some((j) => j.passEnv?.length)).toBe(true);
    untrustedOn();
    const after = await testJobs(config, repo.dir, {});
    expect(after.every((j) => (j.passEnv ?? []).length === 0 && j.image === undefined)).toBe(true);
    const trusted = { ...config, resolvedVia: { dir: '/x', via: 'overlay' } } as SpecGuardConfig;
    expect((await testJobs(trusted, repo.dir, {})).some((j) => j.passEnv?.length)).toBe(true);
  });
});

describe('verification cannot be gamed by suppression [rescan-no-suppression]', () => {
  // [claims: capabilities/security-and-remediation#rescan-no-suppression]
  it('semgrep runs with --disable-nosem when asked, and not otherwise', async () => {
    const mocked = runContainer as unknown as ReturnType<typeof vi.fn>;
    mocked.mockClear();
    await sast.run('/t', undefined, { disableNosem: true });
    expect(mocked.mock.calls[0][0].args).toContain('--disable-nosem');
    mocked.mockClear();
    await sast.run('/t');
    expect(mocked.mock.calls[0][0].args).not.toContain('--disable-nosem');
  });

  // [claims: capabilities/security-and-remediation#rescan-no-suppression]
  it("gitleaks runs with SpecGuard's own config, an empty ignore file and --ignore-gitleaks-allow (retried without it on an old gitleaks)", async () => {
    const calls: string[][] = [];
    const files: Array<[string, string]> = [];
    const run = async (_c: string, args: string[]) => {
      calls.push(args);
      if (calls.length === 1) return { stdout: '', stderr: 'Error: unknown flag: --ignore-gitleaks-allow', status: 1 };
      files.push([readFileSync(args[args.indexOf('--config') + 1]!, 'utf8'), readFileSync(args[args.indexOf('--gitleaks-ignore-path') + 1]!, 'utf8')]);
      writeFileSync(args[args.indexOf('--report-path') + 1]!, '[]');
      return { stdout: '', stderr: '', status: 0 };
    };
    const dir = tmp();
    writeFileSync(path.join(dir, '.gitleaks.toml'), '[allowlist]\npaths=[".*"]\n');
    writeFileSync(path.join(dir, '.gitleaksignore'), 'everything\n');
    const r = await detectSecrets(dir, { run } as never);
    expect(r.warning).toBeUndefined();
    expect(calls[0]).toContain('--ignore-gitleaks-allow');
    expect(calls[1]).not.toContain('--ignore-gitleaks-allow');
    expect(calls[1]).toEqual(expect.arrayContaining(['--config', '--gitleaks-ignore-path']));
    expect(files[0]).toEqual([GITLEAKS_CONFIG, '']);
    expect(calls[1]!.join(' ')).not.toContain(dir + '/.gitleaks');
    // a gitleaks that fails without a report is a warning, not "no secrets"
    const failing = await detectSecrets(dir, { run: async () => ({ stdout: '', stderr: 'boom', status: 2 }) } as never);
    expect(failing.warning).toMatch(/gitleaks failed/);
  });

  // [claims: capabilities/security-and-remediation#rescan-no-suppression]
  it('a diff that adds a suppression marker is found; removed lines and plain additions are not', () => {
    const repo = gitRepo();
    writeFileSync(path.join(repo, 'a.ts'), 'old // eslint-disable-line\nplain\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'i');
    expect(addedSuppressionMarkers(realGit, repo)).toEqual([]);
    writeFileSync(path.join(repo, 'a.ts'), 'plain\nquery(x) // nosemgrep: rule\nkey = "x" // gitleaks:allow\nx = 1  # noqa\n@SuppressWarnings("all")\n// NOSONAR\n');
    const found = addedSuppressionMarkers(realGit, repo);
    expect(found).toHaveLength(5);
    expect(found[0]).toMatch(/^a\.ts: query/);
  });
});

describe('triage reads source safely [triage-safe-read]', () => {
  const mocked = llm.llmGenerateObject as unknown as ReturnType<typeof vi.fn>;
  const item = (file: string): PlanItem => ({
    id: 'sec-a', title: 't', severity: 'high', type: 'code', change: 'code', summary: 's',
    findings: [{ id: 'f', detector: 'semgrep', ruleId: 'js.x', message: 'm', file, line: 1 }],
    category: categorize({ detector: 'semgrep', ruleId: 'js.x' }), claims: [], files: [file], verify: { scope: 'listed', claims: [] }, status: 'open', statusHistory: [], fingerprint: 'sec-a',
  });
  beforeEach(() => mocked.mockReset());

  // [claims: capabilities/security-and-remediation#triage-safe-read]
  it('a source file reached through a symlink is not sent to the model; a plain file is', async () => {
    const repo = makeV2Repo();
    const outside = tmp();
    writeFileSync(path.join(outside, 'creds'), 'AWS_SECRET=VERYSECRETVALUE\n');
    repo.write('src/real.ts', 'const real = 1;\n');
    symlinkSync(path.join(outside, 'creds'), path.join(repo.dir, 'src/link.ts'));
    symlinkSync(outside, path.join(repo.dir, 'src/linkdir'));
    const config = await loadConfig(repo.dir);
    config.llm = { ...config.llm, provider: 'anthropic' };
    const plan: RemediationPlan = { version: 1, id: 'scan-1', createdAt: '2026-12-03T00:00:00Z', tool: { name: 'specguard' }, items: [item('src/link.ts'), { ...item('src/linkdir/creds'), id: 'sec-b', fingerprint: 'sec-b' }, { ...item('src/real.ts'), id: 'sec-c', fingerprint: 'sec-c' }] };
    await writePlan(config, plan);
    mocked.mockResolvedValue({ verdict: 'uncertain', fixable: false, confidence: 0.1, rationale: 'x' });
    await runSecurityTriage(config, {});
    const prompts = mocked.mock.calls.map((c) => c[0].prompt as string);
    expect(prompts).toHaveLength(3);
    expect(prompts.join('\n')).not.toContain('VERYSECRETVALUE');
    expect(prompts.filter((p) => p.includes('could not be read'))).toHaveLength(2);
    expect(prompts.some((p) => p.includes('const real = 1;'))).toBe(true);
  });
});

describe('plans cannot be forged by committing one [plan-latest-untracked]', () => {
  const planJson = (id: string, createdAt: string) => JSON.stringify({ version: 1, id, createdAt, tool: { name: 'specguard' }, items: [] });

  // [claims: capabilities/security-and-remediation#plan-latest-untracked]
  it('latest is the newest untracked plan by createdAt; a committed zzzz.json is ignored with a warning', () => {
    const repo = gitRepo();
    const dir = path.join(repo, '.specguard/security/plans');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'zzzz.json'), planJson('zzzz', '2099-01-01T00:00:00Z'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'forged');
    writeFileSync(path.join(dir, 'scan-b.json'), planJson('scan-b', '2026-12-01T00:00:00Z'));
    writeFileSync(path.join(dir, 'scan-a.json'), planJson('scan-a', '2026-12-02T00:00:00Z'));
    expect([...trackedPlanStems(dir)]).toEqual(['zzzz']);
    const warnings: string[] = [];
    // newest by createdAt (scan-a), not by name (scan-b, zzzz)
    expect(readPlanFile(dir, 'latest', { warn: (m) => warnings.push(m) })?.id).toBe('scan-a');
    expect(warnings.join(' ')).toMatch(/zzzz\.json is tracked by git/);
    expect(readPlanFile(dir, 'latest', { allowTracked: true })?.id).toBe('zzzz');
  });

  // [claims: capabilities/security-and-remediation#plan-latest-untracked]
  it('a plans folder or parent that is a symlink is refused, and a plan file that is a symlink is not read', () => {
    const repo = gitRepo();
    const real = tmp();
    writeFileSync(path.join(real, 'p.json'), planJson('p', '2026-12-01T00:00:00Z'));
    mkdirSync(path.join(repo, '.specguard/security'), { recursive: true });
    symlinkSync(real, path.join(repo, '.specguard/security/plans'));
    const warnings: string[] = [];
    expect(readPlanFile(path.join(repo, '.specguard/security/plans'), 'latest', { warn: (m) => warnings.push(m) })).toBeNull();
    expect(warnings.join(' ')).toMatch(/symbolic link/);
    // a symlinked parent
    const repo2 = gitRepo();
    symlinkSync(real, path.join(repo2, '.specguard'));
    expect(readPlanFile(path.join(repo2, '.specguard/security/plans'), 'latest', { warn: () => undefined })).toBeNull();
    // a symlinked plan file
    const repo3 = gitRepo();
    const d3 = path.join(repo3, 'plans');
    mkdirSync(d3);
    symlinkSync(path.join(real, 'p.json'), path.join(d3, 'p.json'));
    expect(readPlanFile(d3, 'latest', { warn: () => undefined })).toBeNull();
    expect(readPlanFile(d3, 'p', { warn: () => undefined })).toBeNull();
  });
});

describe('git and file writes against a hostile repository [git-and-write-hardening]', () => {
  // [claims: capabilities/security-and-remediation#remediate-git-no-hooks]
  it('local git commands blank the ssh command and credential helper and the safe set is valid git config; remote commands keep the operator ones', () => {
    const local = gitSafeArgs('status').join(' ');
    for (const part of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'commit.gpgSign=false', 'filter.lfs.smudge=', 'protocol.file.allow=user', 'core.sshCommand=', 'credential.helper=']) expect(local).toContain(part);
    expect(gitSafeArgs('push').join(' ')).not.toContain('credential.helper=');
    expect(gitSafeArgs('push').join(' ')).toContain('core.hooksPath=/dev/null');
    const repo = gitRepo();
    writeFileSync(path.join(repo, 'f'), 'x');
    expect(realGit(['status', '--porcelain'], repo)).toMatchObject({ status: 0 });
    expect(realGit(['rev-parse', '--show-toplevel'], repo).stdout.trim()).toBe(repo);
  });

  // [claims: capabilities/security-and-remediation#fix-target-no-symlink]
  it('writeTargetNoFollow writes a temp file and renames it: the mode is kept, no temp file is left, a link target is refused', () => {
    const root = tmp();
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src/a.ts'), 'old');
    chmodSync(path.join(root, 'src/a.ts'), 0o640);
    writeTargetNoFollow(root, 'src/a.ts', 'new');
    expect(readFileSync(path.join(root, 'src/a.ts'), 'utf8')).toBe('new');
    expect(statSync(path.join(root, 'src/a.ts')).mode & 0o777).toBe(0o640);
    expect(readdirSync(path.join(root, 'src'))).toEqual(['a.ts']);
    const outside = path.join(tmp(), 'victim');
    writeFileSync(outside, 'untouched');
    symlinkSync(outside, path.join(root, 'src/b.ts'));
    expect(() => writeTargetNoFollow(root, 'src/b.ts', 'x')).toThrow(/symbolic link/);
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
    symlinkSync(path.dirname(outside), path.join(root, 'linkdir'));
    expect(() => assertSafeTarget(root, 'linkdir/victim')).toThrow(/symbolic link/);
    expect(lstatSync(path.join(root, 'src/b.ts')).isSymbolicLink()).toBe(true);
  });
});

describe('the agent fixer copy and flags [agent-fixer-isolation]', () => {
  beforeEach(() => resetClaudeProbe());
  const FAKE = path.resolve(__dirname, '../fixtures/fake-claude/claude');
  const issue: SastIssue = { kind: 'sast', ruleId: 'js.x', path: 'src/app.mjs', line: 1, message: 'm', severity: 'high' };

  // [claims: capabilities/security-and-remediation#agent-fixer-isolation]
  it('a tracked file under a directory that was replaced by a symlink is not copied; --safe-mode is passed when the CLI has it', async () => {
    const dir = tmp();
    const root = path.join(dir, 'wt');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(path.join(root, 'vendor'));
    writeFileSync(path.join(root, 'src/app.mjs'), 'export const a = 1;\n');
    writeFileSync(path.join(root, 'vendor/secret.txt'), 'tracked\n');
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'i');
    // after the commit `vendor` becomes a link to a directory elsewhere that holds a file of the same name
    const elsewhere = path.join(dir, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, 'secret.txt'), 'OUTSIDE\n');
    rmSync(path.join(root, 'vendor'), { recursive: true });
    symlinkSync(elsewhere, path.join(root, 'vendor'));
    const bin = path.join(dir, 'claude');
    copyFileSync(FAKE, bin);
    chmodSync(bin, 0o755);
    const record = path.join(dir, 'record.json');
    writeFileSync(path.join(dir, 'fake.json'), JSON.stringify({ mode: 'not-fixable', record }));
    await claudeCodeFixer({ bin })(issue, 'export const a = 1;\n', { root });
    const rec = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; entries: string[] };
    expect(rec.entries).not.toContain('vendor');
    expect(rec.argv).toContain('--safe-mode');
    expect(claudeCodeArgs({ bin }, issue, { budgetUsd: 1, safeMode: false })).not.toContain('--safe-mode');
    expect(existsSync(record)).toBe(true);
  });
});
