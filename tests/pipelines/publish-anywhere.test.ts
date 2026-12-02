import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/core/config.js';
import { planToSarif } from '../../src/core/sarif.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import { writePlan } from '../../src/pipelines/security-plan.js';
import { buildSnapshot, runPublish, DEFAULT_SNAPSHOT_FILE } from '../../src/pipelines/publish.js';
import { backendMakers, openPlan, startOn, type BranchServer } from '../helpers/branch-fixture.js';
import type { TmpRepo } from '../helpers/repo.js';
import { gitInit, makeV2Repo } from '../helpers/v2-repo.js';

const git = (repo: TmpRepo, ...args: string[]): string => execFileSync('git', args, { cwd: repo.dir, encoding: 'utf8' }).trim();
const snapshotFile = (repo: TmpRepo): string => path.join(repo.dir, DEFAULT_SNAPSHOT_FILE);
const localSnapshot = (repo: TmpRepo): Snapshot => JSON.parse(readFileSync(snapshotFile(repo), 'utf8')) as Snapshot;

/** A repo on branch `feat/x` with an open plan, as a developer leaves it after `security scan`. */
async function laptopRepo(): Promise<TmpRepo> {
  const repo = makeV2Repo();
  repo.write('.gitignore', '.specguard/\n');
  gitInit(repo.dir);
  git(repo, 'checkout', '-q', '-b', 'feat/x');
  await writePlan(await loadConfig(repo.dir), openPlan('plan-local', 2, 'src/auth/login.ts'));
  return repo;
}

/** The environment of a laptop: no CI variables at all. */
const NO_CI: NodeJS.ProcessEnv = {};

let started: BranchServer | undefined;
afterEach(async () => {
  await started?.stop();
  started = undefined;
});

describe('publish outside GitHub Actions [publish-anywhere]', () => {
  // [claims: capabilities/gate-publish-anywhere#publish-off-actions-provenance]
  it('tags the snapshot with git HEAD and the checked-out branch, or the branch named by --branch', async () => {
    const repo = await laptopRepo();
    const config = await loadConfig(repo.dir);
    const head = git(repo, 'rev-parse', 'HEAD');
    const snap = await buildSnapshot(config, { project: 'demo', env: NO_CI });
    expect(snap).toMatchObject({ commit: head, branch: 'feat/x', origin: 'local' });
    const named = await buildSnapshot(config, { project: 'demo', env: NO_CI, branch: 'agent/fix-1' });
    expect(named).toMatchObject({ commit: head, branch: 'agent/fix-1' });
  });

  // [claims: capabilities/gate-publish-anywhere#publish-off-actions-provenance]
  it('refuses --push from a detached HEAD without --branch, naming --branch, and still writes the local snapshot', async () => {
    const repo = await laptopRepo();
    git(repo, 'checkout', '-q', '--detach');
    started = await startOn(await backendMakers[0]![1]());
    const token = await started.mint({ name: 'laptop', role: 'maintainer', project: 'demo' });
    const r = await runPublish(await loadConfig(repo.dir), { project: 'demo', push: true, server: started.base, token, env: NO_CI });
    expect(r.exitCode).not.toBe(0);
    expect(r.messages.join('\n')).toContain('--branch');
    expect(existsSync(snapshotFile(repo))).toBe(true);
    expect(await started.backend.snapshots.latest('demo')).toBeUndefined();

    const ok = await runPublish(await loadConfig(repo.dir), { project: 'demo', push: true, server: started.base, token, env: NO_CI, branch: 'agent/detached' });
    expect(ok.exitCode).toBe(0);
    expect((await started.backend.snapshots.latestOnBranch('demo', 'agent/detached'))?.record.branch).toBe('agent/detached');
  });

  // [claims: capabilities/gate-publish-anywhere#runner-kind-recorded]
  it('records the runner kind from --runner, SPECGUARD_RUNNER or the environment, and a stored snapshot needs none', async () => {
    const repo = await laptopRepo();
    const config = await loadConfig(repo.dir);
    expect((await buildSnapshot(config, { project: 'demo', env: NO_CI })).runner).toEqual({ kind: 'laptop' });
    expect((await buildSnapshot(config, { project: 'demo', env: { GITHUB_ACTIONS: 'true' } })).runner).toEqual({ kind: 'github-actions' });
    expect((await buildSnapshot(config, { project: 'demo', env: { SPECGUARD_RUNNER: 'cloud-agent' } })).runner).toEqual({ kind: 'cloud-agent' });
    expect((await buildSnapshot(config, { project: 'demo', env: NO_CI, runner: 'command-node' })).runner).toEqual({ kind: 'command-node' });
    // The field is optional on the wire: a snapshot without it still parses.
    const { parseSnapshot } = await import('../../src/core/snapshot.js');
    const bare = JSON.parse(JSON.stringify(await buildSnapshot(config, { project: 'demo', env: NO_CI }))) as Record<string, unknown>;
    delete bare.runner;
    expect(parseSnapshot(JSON.stringify(bare)).ok).toBe(true);
    bare.runner = { kind: 'toaster' };
    expect(parseSnapshot(JSON.stringify(bare)).ok).toBe(false);
  });

  // [claims: capabilities/gate-publish-anywhere#runner-kind-recorded]
  it('refuses an unknown runner kind before writing anything', async () => {
    const repo = await laptopRepo();
    const r = await runPublish(await loadConfig(repo.dir), { project: 'demo', runner: 'toaster', env: NO_CI });
    expect(r.exitCode).not.toBe(0);
    expect(r.messages.join('\n')).toContain('toaster');
    expect(existsSync(snapshotFile(repo))).toBe(false);
    const viaEnv = await runPublish(await loadConfig(repo.dir), { project: 'demo', env: { SPECGUARD_RUNNER: 'toaster' } });
    expect(viaEnv.exitCode).not.toBe(0);
    expect(existsSync(snapshotFile(repo))).toBe(false);
  });

  // [claims: capabilities/gate-publish-anywhere#runner-does-not-certify]
  it('changes neither origin nor any proof the snapshot carries, whatever the runner kind', async () => {
    const repo = await laptopRepo();
    const config = await loadConfig(repo.dir);
    const strip = (s: Snapshot): unknown => {
      const { runner: _runner, createdAt: _createdAt, ...rest } = JSON.parse(JSON.stringify(s)) as Snapshot & { trace: { generated?: string } };
      delete rest.trace.generated;
      return rest;
    };
    const base = strip(await buildSnapshot(config, { project: 'demo', env: NO_CI, runner: 'laptop' }));
    for (const kind of ['github-actions', 'cloud-agent', 'command-node']) {
      expect(strip(await buildSnapshot(config, { project: 'demo', env: NO_CI, runner: kind }))).toEqual(base);
    }
    const proofStatement = readFileSync(path.join(process.cwd(), 'src/core/proof-statement.ts'), 'utf8');
    expect(proofStatement).not.toMatch(/runner/i);
  });
});

describe.each(backendMakers)('publish then read back: %s [publish-anywhere-readback]', (_name, make) => {
  // [claims: capabilities/gate-publish-anywhere#publish-then-read-back]
  it('serves what a laptop pushed with the project token, without CI variables, to a viewer token', async () => {
    const repo = await laptopRepo();
    started = await startOn(await make());
    const maint = await started.mint({ name: 'laptop', role: 'maintainer', project: 'demo' });
    const viewer = await started.mint({ name: 'defense-command', role: 'viewer', project: 'demo' });

    const r = await runPublish(await loadConfig(repo.dir), { project: 'demo', push: true, server: started.base, token: maint, env: NO_CI });
    expect(r.exitCode).toBe(0);
    const local = localSnapshot(repo);

    const meta = await fetch(`${started.base}/api/v1/projects/demo/security/plans/latest?branch=feat%2Fx`, { headers: { authorization: `Bearer ${viewer}` } });
    expect(meta.status).toBe(200);
    const body = (await meta.json()) as { commit: string; runner: { kind: string }; plan: unknown };
    expect(body).toMatchObject({ commit: local.commit, runner: { kind: 'laptop' } });
    expect(body.plan).toEqual(local.plans[0]);

    const sarif = await fetch(`${started.base}/api/v1/projects/demo/security/sarif?branch=feat%2Fx`, { headers: { authorization: `Bearer ${viewer}` } });
    expect(JSON.parse(await sarif.text())).toEqual(planToSarif(local.plans[0]!));
  });

  // [claims: capabilities/gate-publish-anywhere#read-only-caller-refused]
  it('fails `publish --push` with a viewer token, prints the refusal, writes the local file and stores nothing', async () => {
    const repo = await laptopRepo();
    rmSync(snapshotFile(repo), { force: true });
    started = await startOn(await make());
    const viewer = await started.mint({ name: 'defense-command', role: 'viewer', project: 'demo' });
    const r = await runPublish(await loadConfig(repo.dir), { project: 'demo', push: true, server: started.base, token: viewer, env: NO_CI });
    expect(r.exitCode).not.toBe(0);
    expect(r.messages.join('\n')).toContain('403');
    expect(existsSync(snapshotFile(repo))).toBe(true);
    expect(await started.backend.snapshots.latestOnBranch('demo', 'feat/x')).toBeUndefined();
  });
});
