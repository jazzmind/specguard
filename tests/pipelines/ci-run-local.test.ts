import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { readCiContext } from '../../src/ci/context.js';
import { loadConfig } from '../../src/core/config.js';
import { ExitCode } from '../../src/core/exit-codes.js';
import { readNote, resolveNotesConfig } from '../../src/core/proof-store.js';
import type { ProofPacket } from '../../src/core/proof-packet.js';
import { ciContextFromEnv, runCi } from '../../src/pipelines/ci-run.js';
import { addFreeShippingClaim, approveShop, changeRepo, writeShopCode, writeShopTests } from '../helpers/change-fixture.js';
import { sh } from '../helpers/notes-git.js';
import type { TmpRepo } from '../helpers/repo.js';
import { gitCommit } from '../helpers/v2-repo.js';

vi.setConfig({ testTimeout: 180_000 });

const NOW = new Date('2026-10-26T12:00:00.000Z');
const noSleep = async (): Promise<void> => undefined;
const GITIGNORE = ['.specguard/ci/', '.specguard/runs/', '.specguard/cache/', '.specguard/coverage/', '.specguard/proofs.json', 'report.json', 'argv.json', ''].join('\n');

interface Scenario {
  repo: TmpRepo;
  base: string;
  head: string;
}

/** A repo on `main` and a `feat` branch that adds a requirement, its test and code. The origin remote points nowhere reachable. */
async function scenario(o: { approve?: boolean } = {}): Promise<Scenario> {
  const repo = changeRepo();
  const configFile = path.join(repo.dir, '.specguard/config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  writeFileSync(configFile, JSON.stringify({ ...config, enforce: { default: 'enforce' } }));
  repo.write('.gitignore', GITIGNORE);
  gitCommit(repo.dir, 'enforce and ignore');
  sh(repo.dir, 'branch', '-M', 'main');
  sh(repo.dir, 'remote', 'add', 'origin', 'https://github.invalid/o/r.git');
  const base = sh(repo.dir, 'rev-parse', 'HEAD');
  sh(repo.dir, 'checkout', '-q', '-b', 'feat');
  addFreeShippingClaim(repo);
  writeShopTests(repo);
  writeShopCode(repo);
  if (o.approve !== false) await approveShop(repo);
  gitCommit(repo.dir, 'free shipping');
  return { repo, base, head: sh(repo.dir, 'rev-parse', 'HEAD') };
}

/** What a laptop looks like to the gate: no Actions variables. */
const laptop = (): ReturnType<typeof ciContextFromEnv> => ciContextFromEnv({});

/** The Actions pull request context for the same tree, with no token (so nothing can be read from or written to GitHub). */
function actionsContext(s: Scenario): ReturnType<typeof readCiContext> {
  const env: NodeJS.ProcessEnv = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: '/event.json', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: s.head };
  const payload = { pull_request: { number: 7, user: { login: 'dev' }, head: { sha: s.head, repo: { full_name: 'o/r' } }, base: { sha: s.base } } };
  return readCiContext(env, () => payload);
}

const packetOf = (repo: TmpRepo): ProofPacket => JSON.parse(readFileSync(path.join(repo.dir, '.specguard/ci/packet.json'), 'utf8')) as ProofPacket;

describe('ci run outside GitHub Actions [ci-run-local]', () => {
  // [claims: capabilities/gate-publish-anywhere#ci-run-off-actions]
  it('takes HEAD and the merge base with the default branch, writes the packet and the local proof note, and contacts no one', async () => {
    const s = await scenario();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const r = await runCi(await loadConfig(s.repo.dir), laptop(), { now: NOW }, { env: {}, sleep: noSleep });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(r.packet?.base).toBe(s.base);
      expect(r.packet?.head).toBe(s.head);
      expect(packetOf(s.repo)).toMatchObject({ head: s.head, base: s.base });
      for (const f of ['packet.json', 'packet.md', 'statement.json', 'note.json']) expect(existsSync(path.join(s.repo.dir, '.specguard/ci', f))).toBe(true);
      expect(r.note).toMatchObject({ written: true, pushed: false });
      const read = readNote(s.repo.dir, resolveNotesConfig((await loadConfig(s.repo.dir)).proofStore), s.head);
      expect(read?.ok).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // [claims: capabilities/gate-publish-anywhere#runner-does-not-certify]
  it('cannot write a CI-stamped proof note: a local run is plainly local', async () => {
    const s = await scenario();
    const config = await loadConfig(s.repo.dir);
    const r = await runCi(config, laptop(), { now: NOW }, { env: {}, sleep: noSleep });
    expect(r.note).toMatchObject({ written: true });
    const read = readNote(s.repo.dir, resolveNotesConfig(config.proofStore), s.head);
    expect(read?.ok).toBe(true);
    if (!read?.ok) return;
    // readers treat a note whose ci.event is 'local' as provisional, local evidence
    expect(read.note.ci.event).toBe('local');
    expect(read.note.statement.level).not.toBe('certified');
  });

  // [claims: capabilities/gate-publish-anywhere#ci-run-off-actions]
  it('uses --base when given, and refuses one that is not a commit', async () => {
    const s = await scenario();
    const config = await loadConfig(s.repo.dir);
    const ok = await runCi(config, laptop(), { now: NOW, base: s.base, dryRun: true }, { env: {}, sleep: noSleep });
    expect(ok.packet?.base).toBe(s.base);
    const bad = await runCi(config, laptop(), { now: NOW, base: 'no-such-ref', dryRun: true }, { env: {}, sleep: noSleep });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.messages.join('\n')).toContain('no-such-ref');
  });

  // [claims: capabilities/gate-publish-anywhere#ci-run-no-base-fails-closed]
  it.each([[false], [true]])('fails closed when no base resolves and none is given: exit 1, no tests, no packet, no note (dry run: %s)', async (dryRun) => {
    const s = await scenario();
    // A single-branch clone: no origin/HEAD, no main, no master.
    sh(s.repo.dir, 'branch', '-m', 'main', 'trunk');
    const config = await loadConfig(s.repo.dir);
    const runTests = vi.fn(async () => {
      throw new Error('no test may run without a base');
    });
    const r = await runCi(config, laptop(), { now: NOW, dryRun }, { env: {}, sleep: noSleep, runTests: runTests as never });
    expect(r.exitCode).toBe(ExitCode.InternalError);
    expect(runTests).not.toHaveBeenCalled();
    const log = r.messages.join('\n');
    expect(log).toContain('no base ref resolves');
    expect(log).toContain('origin/main');
    expect(log).toContain('--base <ref>');
    expect(r.packet).toBeUndefined();
    expect(existsSync(path.join(s.repo.dir, '.specguard/ci/packet.json'))).toBe(false);
    expect(readNote(s.repo.dir, resolveNotesConfig(config.proofStore), s.head)).toBeFalsy();
    // The remedy works: the same clone judges the change against a given base.
    const ok = await runCi(config, laptop(), { now: NOW, base: s.base, dryRun: true }, { env: {}, sleep: noSleep });
    expect(ok.packet?.base).toBe(s.base);
  });

  // [claims: capabilities/gate-publish-anywhere#ci-run-off-actions]
  it('writes no note to the notes ref on a dry run', async () => {
    const s = await scenario();
    const r = await runCi(await loadConfig(s.repo.dir), laptop(), { now: NOW, dryRun: true }, { env: {}, sleep: noSleep });
    expect(r.note?.written ?? false).toBe(false);
    expect(readNote(s.repo.dir, resolveNotesConfig((await loadConfig(s.repo.dir)).proofStore), s.head)).toBeFalsy();
    expect(existsSync(path.join(s.repo.dir, '.specguard/ci/packet.json'))).toBe(true);
  });

  // [claims: capabilities/gate-publish-anywhere#ci-run-off-actions]
  it.each([[true], [false]])('exits as it does under Actions for the same tree (approved: %s)', async (approve) => {
    const s = await scenario({ approve });
    const config = await loadConfig(s.repo.dir);
    const here = await runCi(config, laptop(), { now: NOW, dryRun: true }, { env: {}, sleep: noSleep });
    const there = await runCi(config, actionsContext(s), { now: NOW, dryRun: true }, { env: {}, sleep: noSleep });
    expect(here.packet?.verdict).toBe(there.packet?.verdict);
    expect(here.gate).toBe(there.gate);
    expect(here.exitCode).toBe(there.exitCode);
    if (here.gate === 'fail') expect(here.exitCode).toBe(ExitCode.NotCertified);
  });

  // [claims: capabilities/gate-publish-anywhere#ci-run-off-actions]
  it('blocks with exit 13 when an enforce capability is not approved', async () => {
    const s = await scenario({ approve: false });
    const r = await runCi(await loadConfig(s.repo.dir), laptop(), { now: NOW, dryRun: true }, { env: {}, sleep: noSleep });
    expect(r.packet?.verdict).toBe('blocked');
    expect(r.exitCode).toBe(ExitCode.NotCertified);
    expect(r.gate).toBe('fail');
  });
});
