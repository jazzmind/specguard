/**
 * Untrusted-repository mode (`SPECGUARD_UNTRUSTED_REPO=1`, or the `--untrusted` flag). Remediation installs, builds and
 * tests the repository's code on the host. This mode does not make that safe; it removes the cheapest attacks until a
 * container or VM run is used:
 *
 *  - install, build, typecheck and test commands from the repository's own config are ignored;
 *  - installs skip lifecycle scripts (`npm --ignore-scripts`, pip wheels only) or are refused (poetry, maven, gradle);
 *  - every install/build/test process gets an allowlisted environment (PATH, LANG, a throwaway HOME and TMPDIR, CI=1,
 *    GIT_TERMINAL_PROMPT=0: no SSH agent, no tokens) and runs in its own process group, killed when the step ends.
 *
 * `remediate.sandbox: docker` from a trusted config is used as before.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { realEnvOnly } from './env.js';
import { untrustedRepoMode } from './fixer-trust.js';

export { untrustedRepoMode };

export const UNTRUSTED_NOTICE =
  'untrusted-repo mode: the config\'s install/build/typecheck commands, test.passEnv and test.image are ignored; installs skip lifecycle scripts (or are refused); ' +
  'install, build and test processes get an allowlisted environment and a throwaway HOME and run in a process group killed after each step. ' +
  'This reduces the risk, it is not a sandbox: run remediation in a container or VM for a repository you do not trust.';

let home: string | undefined;

/** One throwaway HOME per process, removed on exit. */
export function throwawayHome(): string {
  if (!home) {
    home = mkdtempSync(path.join(os.tmpdir(), 'sg-untrusted-home-'));
    mkdirSync(path.join(home, 'tmp'), { recursive: true });
    const dir = home;
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    });
  }
  return home;
}

/** PATH entries that are absolute and are not a project's `node_modules/.bin`. */
function safePath(p: string | undefined): string {
  return (p ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !d.split(/[\\/]/).includes('node_modules')).join(path.delimiter);
}

/**
 * The whole environment of a process that runs repository code in untrusted mode. `extra` is what SpecGuard itself adds
 * (a reporter setting); `pass` names variables a trusted config asked to forward.
 */
export function sanitizedEnv(extra: Record<string, string | undefined> = {}, pass: string[] = [], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const real = realEnvOnly(base);
  const h = throwawayHome();
  const out: NodeJS.ProcessEnv = {
    PATH: safePath(real.PATH),
    LANG: real.LANG ?? 'C.UTF-8',
    HOME: h,
    TMPDIR: path.join(h, 'tmp'),
    CI: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of pass) if (real[name] !== undefined && !/^(SSH_AUTH_SOCK|HOME|PATH)$/.test(name)) out[name] = real[name];
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = v;
  return out;
}

/** Runs `argv[1]` through a shell in its own process group and kills the group when it ends or `argv[2]` ms pass. */
const WRAPPER = `
const { spawn } = require('node:child_process');
const [cmd, ms] = [process.argv[1], Number(process.argv[2])];
const child = spawn(cmd, { shell: true, detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
let timedOut = false;
const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
const timer = setTimeout(() => { timedOut = true; kill(); }, ms);
child.on('error', () => { clearTimeout(timer); process.exit(127); });
child.on('close', (code) => { clearTimeout(timer); kill(); process.exit(timedOut ? 124 : (code === null ? 1 : code)); });
`;

/** Run a shell command line in untrusted mode: allowlisted env, own process group, group killed after. */
export function runIsolatedSync(command: string, opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): { output: string; exitCode: number; timedOut: boolean } {
  const res = spawnSync(process.execPath, ['-e', WRAPPER, command, String(opts.timeoutMs)], {
    cwd: opts.cwd,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: opts.env,
    timeout: opts.timeoutMs + 15_000,
  });
  const exitCode = res.status ?? 1;
  return { output: `${res.stdout ?? ''}${res.stderr ?? ''}`, exitCode, timedOut: exitCode === 124 };
}
