/**
 * Trust rules for the agent fixer. The repository being remediated is untrusted, so the settings that decide which
 * program runs, where the gateway key goes and which key is sent come only from the operator: environment variables
 * or a config that lives outside the repository (`SPECGUARD_CONFIG`, an overlay). A config inside the repository is
 * still read for non-sensitive keys (model, turns, budget, timeout).
 *
 * Also holds the list of credential names that child processes running repository code must not inherit.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type { SpecGuardConfig } from './types.js';

/**
 * Credentials that SpecGuard itself uses and a project's tests have no business with. They are taken out of the
 * environment of a test command (the command is project code, and so are the dependencies it loads) unless the app's
 * `test.passEnv` names them, for the project whose tests really do call a model.
 */
export const WITHHELD_ENV = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'LITELLM_API_KEY', 'SPECGUARD_TOKEN', 'SPECGUARD_BOOTSTRAP_TOKEN'];

export const ENV_FIXER = 'SPECGUARD_FIXER';
export const ENV_BIN = 'SPECGUARD_CLAUDE_BIN';
export const ENV_BASE_URL = 'SPECGUARD_CLAUDE_BASE_URL';
export const ENV_API_KEY_ENV = 'SPECGUARD_CLAUDE_API_KEY_ENV';
export const ENV_HEADERS = 'SPECGUARD_CLAUDE_HEADERS';

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** Names the key variable may never be: ambient credentials of other systems, and variables the process depends on. */
const KEY_DENY = /^(GITHUB_|GH_|GITLAB_|AWS_|AZURE_|GOOGLE_|GCP_|NPM_|YARN_|PNPM_|PYPI_|TWINE_|DOCKER_|SSH_|GPG_|CI_JOB_|SPECGUARD_TOKEN|SPECGUARD_BOOTSTRAP_TOKEN|OPENAI_)|^(PATH|HOME|USER|SHELL|TMPDIR|LANG|PWD|TOKEN|SECRET|PASSWORD)$/;
/** The key variable names a repo-independent config may use without an explicit environment override. */
const KEY_ALLOW = /^(ANTHROPIC_API_KEY|[A-Z][A-Z0-9_]*_GATEWAY_KEY|[A-Z][A-Z0-9_]*_GW_KEY)$/;

/** Whether `name` may carry the gateway key. `fromEnv` names come from the operator's own environment and need only be well formed and not an ambient credential. */
export function validApiKeyEnv(name: unknown, fromEnv = false): name is string {
  if (typeof name !== 'string' || !ENV_NAME.test(name) || KEY_DENY.test(name)) return false;
  return fromEnv || KEY_ALLOW.test(name);
}

/** Where the config that was loaded lives: inside the repository (untrusted) or outside it (env config, overlay). */
export function configIsTrusted(config: Pick<SpecGuardConfig, 'resolvedVia'>): boolean {
  const via = config.resolvedVia?.via;
  return via !== undefined && via !== 'repo';
}

/** An absolute path to an executable, or null. A bare name is looked up once on PATH without relative entries or `node_modules/.bin`. */
export function resolveBin(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!bin || /[\0\n\r]/.test(bin)) return null;
  const executable = (p: string): boolean => {
    try {
      if (!statSync(p).isFile()) return false;
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (bin.includes('/') || bin.includes(path.sep)) return path.isAbsolute(bin) && executable(bin) ? realpathOr(bin) : null;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir) || dir.split(/[\\/]/).includes('node_modules')) continue;
    const candidate = path.join(dir, bin);
    if (executable(candidate)) return candidate;
  }
  return null;
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export interface FixerSettings {
  fixer: 'llm' | 'claude-code';
  /** True when `SPECGUARD_FIXER=claude-code` was set explicitly by the operator. */
  fixerFromEnv: boolean;
  bin?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  extraHeaders?: Record<string, string>;
  /** What was ignored or refused, for the run log. */
  warnings: string[];
}

function parseHeaders(raw: string | undefined, warnings: string[]): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
    }
  } catch {
    /* fall through */
  }
  warnings.push(`${ENV_HEADERS} is not a JSON object of strings; ignored`);
  return undefined;
}

/**
 * The fixer engine and its trust-sensitive settings. Order: environment variables, then a trusted config (outside the
 * repository), never the repository's own config. `llm.baseUrl`, `llm.apiKeyEnv` and `llm.headers` are inherited only
 * when the provider is `anthropic` or `litellm` and the config is trusted.
 */
export function resolveFixerSettings(config: SpecGuardConfig, env: NodeJS.ProcessEnv = process.env): FixerSettings {
  const warnings: string[] = [];
  const trusted = configIsTrusted(config);
  const rc = config.remediate ?? {};
  const cc = rc.claudeCode ?? {};
  const inRepo: string[] = [];
  if (!trusted) {
    if (rc.fixer) inRepo.push('remediate.fixer');
    for (const k of ['bin', 'baseUrl', 'apiKeyEnv', 'extraHeaders'] as const) if (cc[k] !== undefined) inRepo.push(`remediate.claudeCode.${k}`);
    for (const k of ['baseUrl', 'apiKeyEnv', 'headers'] as const) if (config.llm?.[k] !== undefined) inRepo.push(`llm.${k}`);
    if (inRepo.length) warnings.push(`ignored ${inRepo.join(', ')} from the repository's own config: the repository is untrusted. Set ${ENV_FIXER}, ${ENV_BIN}, ${ENV_BASE_URL}, ${ENV_API_KEY_ENV} or ${ENV_HEADERS}, or use a config outside the repository (SPECGUARD_CONFIG or an overlay)`);
  }
  const inheritLlm = trusted && (config.llm?.provider === 'anthropic' || config.llm?.provider === 'litellm');

  const envFixer = env[ENV_FIXER]?.trim();
  let fixer: 'llm' | 'claude-code' = trusted && rc.fixer ? rc.fixer : 'llm';
  let fixerFromEnv = false;
  if (envFixer === 'claude-code' || envFixer === 'llm') {
    fixer = envFixer;
    fixerFromEnv = envFixer === 'claude-code';
  } else if (envFixer) warnings.push(`${ENV_FIXER}=${envFixer} is not llm or claude-code; ignored`);

  let bin: string | undefined;
  const wantBin = env[ENV_BIN]?.trim() || (trusted ? cc.bin : undefined) || 'claude';
  const resolved = resolveBin(wantBin, env);
  if (resolved) bin = resolved;
  else warnings.push(`claude binary "${wantBin}" is not an absolute path to an executable or a name found on PATH (relative and node_modules/.bin entries are skipped)`);

  const baseUrl = env[ENV_BASE_URL]?.trim() || (trusted ? cc.baseUrl ?? (inheritLlm ? config.llm.baseUrl : undefined) : undefined) || undefined;

  let apiKeyEnv: string | undefined;
  const envKey = env[ENV_API_KEY_ENV]?.trim();
  const keyCandidates: Array<[unknown, boolean]> = [[envKey, true], [trusted ? cc.apiKeyEnv : undefined, false], [inheritLlm ? config.llm.apiKeyEnv : undefined, false]];
  for (const [name, fromEnv] of keyCandidates) {
    if (name === undefined || name === '') continue;
    if (validApiKeyEnv(name, fromEnv)) { apiKeyEnv = name as string; break; }
    warnings.push(`${String(name)} is not allowed as the gateway key variable (use ANTHROPIC_API_KEY, a name ending _GATEWAY_KEY or _GW_KEY, or set ${ENV_API_KEY_ENV})`);
  }

  const extraHeaders = parseHeaders(env[ENV_HEADERS], warnings) ?? (trusted ? { ...(inheritLlm ? config.llm.headers : {}), ...cc.extraHeaders } : undefined);
  return { fixer, fixerFromEnv, bin, baseUrl, apiKeyEnv, extraHeaders: extraHeaders && Object.keys(extraHeaders).length ? extraHeaders : undefined, warnings };
}

// ---------------------------------------------------------------------------
// Names of the fixer's key variable, withheld from every child that runs repository code
// ---------------------------------------------------------------------------

const noted = new Set<string>();
const ESSENTIAL = /^(PATH|HOME|USER|SHELL|TMPDIR|LANG|PWD|TERM|LOGNAME)$/;

/** Called by `loadConfig`: remember the configured fixer key name so test and build commands do not inherit it. */
export function noteFixerKeyNames(config: Pick<SpecGuardConfig, 'remediate'>): void {
  noted.clear();
  const n = config.remediate?.claudeCode?.apiKeyEnv;
  if (typeof n === 'string' && ENV_NAME.test(n) && !ESSENTIAL.test(n)) noted.add(n);
}

/** Every variable name that holds the agent fixer's key: the configured one and the operator-provided one. */
export function fixerKeyNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set(noted);
  const e = env[ENV_API_KEY_ENV]?.trim();
  if (e && ENV_NAME.test(e) && !ESSENTIAL.test(e)) out.add(e);
  out.add(ENV_API_KEY_ENV);
  return [...out];
}

/** A copy of `env` without the credentials a command that runs repository code must not see. */
export function withoutFixerSecrets(env: NodeJS.ProcessEnv, keep: string[] = []): NodeJS.ProcessEnv {
  const out = { ...env };
  const k = new Set(keep);
  for (const name of [...WITHHELD_ENV, ...fixerKeyNames(env)]) if (!k.has(name)) delete out[name];
  return out;
}
