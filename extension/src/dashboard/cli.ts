import * as vscode from 'vscode';
import { nodeRuntime, planSpawn, shellQuote, type SpawnPlan } from '../safe-spawn.js';
import * as cp from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

/** Extension directory — set once on activate so the CLI resolver can find the bundled source. */
let _extensionPath: string | undefined;

export function setExtensionPath(extPath: string): void {
  _extensionPath = extPath;
}

/**
 * Resolve the path to the specguard CLI for the given workspace root.
 *
 * Priority:
 *  1. `specguard.cliPath` VS Code setting (explicit override)
 *  2. `{workspace}/node_modules/.bin/specguard` (local npm install in the project)
 *  3. `{workspace}/src/cli/index.ts` (dev: the workspace IS the specguard source repo)
 *  4. `{extensionPath}/dist/cli.js` (bundled CLI baked into every extension build — always available)
 *
 * NOTE: the bare, unqualified npx form is intentionally NOT used as a fallback. There is an
 * unrelated npm package named `specguard@0.2.1` that it would fetch instead,
 * causing "unknown command" errors for import, status, reverse, etc. The
 * terminal commands in commands.ts use `npx -p specguard-ai specguard`, which
 * names the right package explicitly.
 */
export async function resolveCliPath(workspaceRoot: string): Promise<string> {
  const cfg = vscode.workspace.getConfiguration('specguard');
  const custom = cfg.get<string>('cliPath', '');
  if (custom) return custom;

  // 2. Local npm install inside the target project
  const localBin = path.join(workspaceRoot, 'node_modules', '.bin', 'specguard');
  if (fs.existsSync(localBin)) return localBin;

  // 3. Dev: the workspace IS the specguard source repo
  const localSrc = path.join(workspaceRoot, 'src', 'cli', 'index.ts');
  if (fs.existsSync(localSrc)) return localSrc;

  // 4. Bundled CLI — always present in the installed extension's dist/
  if (_extensionPath) {
    const bundledCli = path.join(_extensionPath, 'dist', 'cli.js');
    if (fs.existsSync(bundledCli)) return bundledCli;
  }

  // Nothing found — caller will surface an actionable error
  return '';
}

/**
 * The same CLI as `resolveCliPath`, as a command line a terminal can run. Terminal-driven commands
 * use this so they pick the same CLI (setting, local install, dev checkout, bundled) as the
 * dashboard; with nothing found they fall back to the explicitly named npm package.
 */
export async function resolveCliCommand(workspaceRoot: string): Promise<string> {
  const cli = await resolveCliPath(workspaceRoot);
  if (!cli) return 'npx -p specguard-ai specguard';
  if (cli.endsWith('.js')) return `node ${shellQuote(cli)}`;
  if (cli.endsWith('.ts')) return `node --import tsx ${shellQuote(cli)}`;
  return shellQuote(cli);
}

export { loadDotEnv } from '../env-file.js';
import { runtimeEnvironment } from '../settings.js';
import { armChildTimeout } from '../refresh-control.js';

/**
 * Handle returned by spawnCli — holds the exit-code promise and a kill()
 * function that terminates the child process immediately.
 */
export interface SpawnHandle {
  /** Resolves with the exit code when the process finishes (or is killed). */
  promise: Promise<number>;
  /** Terminate the child process. The promise resolves with exit code -1. */
  kill: () => void;
}

/**
 * Spawn the CLI and stream stdout/stderr line-by-line via onLine.
 * Returns a SpawnHandle so callers can cancel the run mid-flight.
 */
export function spawnCli(cliPath: string, args: string[], cwd: string, onLine: (line: string) => void, extraEnv: NodeJS.ProcessEnv = {}, timeoutMs?: number): SpawnHandle {
  if (!cliPath) {
    // No CLI found — return a fake handle that immediately rejects so the caller
    // can surface an actionable error message to the user.
    const promise = Promise.reject(new Error(
      'SpecGuard CLI not found.\n' +
      'Options:\n' +
      '  • Set "specguard.cliPath" in VS Code settings to point to the bundled CLI\n' +
      '  • Or run `npm install specguard-ai` in your project to install it locally',
    ));
    return { promise: promise.catch((e: unknown) => { throw e; }), kill: () => {} };
  }

  let plan: SpawnPlan;
  try {
    plan = planSpawn(cliPath, args, { node: nodeRuntime().command });
  } catch (err) {
    return { promise: Promise.reject(err), kill: () => {} };
  }

  let proc: cp.ChildProcessWithoutNullStreams | undefined;
  let cancelled = false;
  const promise = runtimeEnvironment(cwd).then((runtimeEnv) => {
    if (cancelled) return -1;
    const env = { ...runtimeEnv, ...nodeRuntime().env, ...extraEnv };
    // No shell: the command and arguments are planned by `planSpawn`, which quotes for cmd.exe where Windows needs it.
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process
    // With a timeout the child leads its own process group (POSIX), so a timeout can kill its whole tree.
    proc = cp.spawn(plan.command, plan.args, { cwd, env, ...(timeoutMs && process.platform !== 'win32' ? { detached: true } : {}), ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });

    return new Promise<number>((resolve, reject) => {
      let buf = '';
      const flush = (chunk: string) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) onLine(l);
      };
      proc!.stdout.on('data', (d: Buffer) => flush(d.toString()));
      proc!.stderr.on('data', (d: Buffer) => flush(d.toString()));
      // A hung CLI is killed and rejected after `timeoutMs`, so it cannot block later refreshes.
      const disarm = timeoutMs ? armChildTimeout(proc!, timeoutMs, () => reject(new Error(`specguard ${args[0] ?? ''} timed out after ${Math.round(timeoutMs / 1000)}s`)), 2_000, true) : () => {};
      proc!.on('close', (code) => { disarm(); if (buf) onLine(buf); resolve(code ?? 0); });
      proc!.on('error', (err) => { disarm(); reject(err); });
    });
  });
  const kill = () => {
    cancelled = true;
    try { proc?.kill('SIGTERM'); } catch { /* already exited */ }
  };

  return { promise, kill };
}
