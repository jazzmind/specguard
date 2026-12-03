/**
 * Loads `.specguard/.env` into the process environment so secrets are available even when the user has not
 * exported them in their shell.
 *
 * Precedence, highest first: the real environment, the repo's own `.specguard/.env`, the workspace's, then the
 * user's own `~/.config/specguard/.env` (one place for a key every workspace should share).
 * Existing variables are never overwritten.
 *
 * Trust: the repository is untrusted, so an env file (the repo's, the workspace's, or the user's) may carry only
 * ordinary values and API keys. It may never set a variable that decides which program runs, which endpoint a key
 * goes to, which config is loaded or what the process loads (`SPECGUARD_*`, `ANTHROPIC_*`, `OPENAI_*`, `AWS_*`,
 * `PATH`, `HOME`, `NODE_OPTIONS`, ...); those come from the real process environment only. The one exception is an
 * API key (`*_API_KEY`, `*_GATEWAY_KEY`, `*_GW_KEY`), and the user's own file may also hold `SPECGUARD_TOKEN`.
 * Every key an env file did set is remembered (`envFileKeys`) so trust checks can tell it from the real environment.
 *
 * Spec: specs/capabilities/workspaces.md
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** A warning when `file` holds secrets and other users on the machine can read it. POSIX only; Windows has no such mode. */
export function envFilePermissionWarning(file: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    const mode = statSync(file).mode & 0o777;
    return mode & 0o077 ? `${file} is readable by other users (mode ${mode.toString(8)}): run chmod 600 on it, it holds secrets` : undefined;
  } catch {
    return undefined;
  }
}

/** The value older versions of `init` put in `.specguard/.env`. */
const PLACEHOLDER_KEY = 'your-key-here';

/** Variables an env file may never set: they steer which code runs, where keys go and which config is trusted. */
const ENV_FILE_DENY =
  /^(SPECGUARD_|ANTHROPIC_|OPENAI_|AWS_|XAI_|LITELLM_|CLAUDE_|NODE_|NPM_|YARN_|PNPM_|PIP_|PYTHON|UV_|POETRY_|GIT_|SSH_|GPG_|LD_|DYLD_|BASH_|XDG_|DOCKER_|JAVA_|MAVEN_|GRADLE_|CARGO_|RUST|GOFLAGS|GOPROXY|GOPATH|SSL_|CURL_|REQUESTS_)|^(PATH|HOME|USERPROFILE|USER|SHELL|TMPDIR|TEMP|TMP|IFS|ENV|CDPATH|PWD|LANG|LC_ALL|TERM|EDITOR|VISUAL|PAGER|BROWSER|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|ZDOTDIR)$/;
/** API keys are the point of an env file: allowed even under a denied family (never a base URL or a trust switch). */
const ENV_FILE_KEY_OK = /^[A-Z][A-Z0-9_]*_(API_KEY|GATEWAY_KEY|GW_KEY)$/;

/** Names set from an env file in this process (never from the real environment). */
const fileLoaded = new Set<string>();

/** Whether `name` was put into the environment by an env file rather than being there to begin with. */
export function envFileKeys(): ReadonlySet<string> {
  return fileLoaded;
}

/** Whether an env file in `scope` may set `name`. */
export function envFileMaySet(name: string, scope: EnvScope = 'repo'): boolean {
  const n = name.toUpperCase();
  if (scope === 'user' && (n === 'SPECGUARD_TOKEN' || n === 'SPECGUARD_BOOTSTRAP_TOKEN')) return true;
  if (ENV_FILE_KEY_OK.test(n) && !n.startsWith('SPECGUARD_')) return true;
  return !ENV_FILE_DENY.test(n);
}

/** A copy of `env` without the variables an env file set: what the operator's own environment provided. */
export function realEnvOnly(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (env !== process.env) return env;
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of fileLoaded) delete out[k];
  return out;
}

function applyDotEnv(file: string, env: NodeJS.ProcessEnv, scope: EnvScope): string[] {
  const refused: string[] = [];
  try {
    for (const raw of readFileSync(file, 'utf-8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      // The placeholder an older `init` wrote is not a key: loading it would shadow the real one and fail with a 401.
      if (val === PLACEHOLDER_KEY) continue;
      if (!key) continue;
      if (!envFileMaySet(key, scope)) {
        if (!refused.includes(key)) refused.push(key);
        continue;
      }
      if (!(key in env)) {
        env[key] = val;
        if (env === process.env) fileLoaded.add(key);
      }
    }
  } catch {
    /* best effort */
  }
  return refused;
}

function refusedWarning(file: string, refused: string[]): string[] {
  return refused.length ? [`${file} sets ${refused.join(', ')}: ignored (an env file cannot set variables that choose code, endpoints or config; set them in the real environment)`] : [];
}

/** The `.specguard/.env` of the workspace that contains `dir`, found through its `workspace.json`. */
function workspaceEnvFile(dir: string): string | undefined {
  try {
    let current = path.resolve(dir);
    for (;;) {
      if (existsSync(path.join(current, '.specguard', 'workspace.json'))) {
        const file = path.join(current, '.specguard', '.env');
        return existsSync(file) ? file : undefined;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  } catch {
    return undefined;
  }
}

/**
 * Load the environment files that apply to `dir`. The repo's file is applied first, so where both name a
 * variable the repo wins; the workspace's file only fills in what is still missing.
 */
export function loadSpecGuardEnv(dir: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  const repoEnv = path.join(dir, '.specguard', '.env');
  if (existsSync(repoEnv)) {
    warnings.push(...refusedWarning(repoEnv, applyDotEnv(repoEnv, env, 'repo')));
    const w = envFilePermissionWarning(repoEnv);
    if (w) warnings.push(w);
  }
  const workspaceEnv = workspaceEnvFile(dir);
  if (workspaceEnv && workspaceEnv !== repoEnv) {
    warnings.push(...refusedWarning(workspaceEnv, applyDotEnv(workspaceEnv, env, 'workspace')));
    const w = envFilePermissionWarning(workspaceEnv);
    if (w) warnings.push(w);
  }
  const userEnv = userEnvFile(env);
  if (userEnv && userEnv !== repoEnv && existsSync(userEnv)) {
    warnings.push(...refusedWarning(userEnv, applyDotEnv(userEnv, env, 'user')));
    const w = envFilePermissionWarning(userEnv);
    if (w) warnings.push(w);
  }
  return warnings;
}

export type EnvScope = 'repo' | 'workspace' | 'user';

/**
 * The per-user env file: `$XDG_CONFIG_HOME/specguard/.env`, else `~/.config/specguard/.env`. Undefined when the
 * given environment names no home (so a test that passes its own `env` never reads the real one).
 */
export function userEnvFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.HOME ?? env.USERPROFILE;
  const base = env.XDG_CONFIG_HOME || (home ? path.join(home, '.config') : undefined);
  return base ? path.join(base, 'specguard', '.env') : undefined;
}

/** The env file for `scope` as seen from `dir`. `workspaceRoot` names the workspace when it is not an ancestor of `dir`. */
export function envFileFor(scope: EnvScope, dir: string, workspaceRoot?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (scope === 'repo') return path.join(dir, '.specguard', '.env');
  if (scope === 'user') return userEnvFile(env);
  return workspaceRoot ? path.join(workspaceRoot, '.specguard', '.env') : (workspaceEnvFile(dir) ?? undefined);
}

/** Whether `file` defines `name` (never returns the value). */
export function dotEnvDefines(file: string, name: string): boolean {
  try {
    return readFileSync(file, 'utf-8')
      .split('\n')
      .some((raw) => {
        const line = raw.trim();
        const eq = line.indexOf('=');
        return !line.startsWith('#') && eq > 0 && line.slice(0, eq).trim() === name && line.slice(eq + 1).trim() !== '';
      });
  } catch {
    return false;
  }
}

/**
 * Set `name` in the env file `file`, replacing an existing line and keeping the rest. The file is written
 * atomically with mode 600 (its folder 700 when created), because it holds secrets.
 * @throws when the name or value could not be read back as one line.
 */
export function setDotEnvValue(file: string, name: string, value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not an environment variable name`);
  if (value === '' || /[\r\n\0]/.test(value)) throw new Error('the value must be one non-empty line');
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  const lines = existing === '' ? [] : existing.replace(/\n$/, '').split('\n');
  const at = lines.findIndex((l) => {
    const eq = l.indexOf('=');
    return eq > 0 && !l.trim().startsWith('#') && l.slice(0, eq).trim() === name;
  });
  const entry = `${name}=${value}`;
  if (at === -1) lines.push(entry);
  else lines[at] = entry;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
