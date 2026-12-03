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

import { realEnvOnly } from './env.js';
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
const KEY_DENY = /^(GITHUB_|GH_|GITLAB_|AWS_|AZURE_|GOOGLE_|GCP_|NPM_|YARN_|PNPM_|PYPI_|TWINE_|DOCKER_|SSH_|GPG_|CI_JOB_|SPECGUARD_TOKEN|SPECGUARD_BOOTSTRAP_TOKEN|OPENAI_|VAULT_|CLOUDFLARE_|HF_|SLACK_|XAI_|AWS_BEARER_|DATABASE_URL$)|^(PATH|HOME|USER|SHELL|TMPDIR|LANG|PWD|TOKEN|SECRET|PASSWORD)$|_PASSWORD$|_SECRET|_PRIVATE_KEY$/;
/** The key variable names a repo-independent config may use without an explicit environment override. */
const KEY_ALLOW = /^(ANTHROPIC_API_KEY|[A-Z][A-Z0-9_]*_GATEWAY_KEY|[A-Z][A-Z0-9_]*_GW_KEY)$/;

/** Whether `name` may carry the gateway key. `fromEnv` names come from the operator's own environment and need only be well formed and not an ambient credential. */
export function validApiKeyEnv(name: unknown, fromEnv = false): name is string {
  if (typeof name !== 'string' || !ENV_NAME.test(name) || KEY_DENY.test(name)) return false;
  return fromEnv || KEY_ALLOW.test(name);
}

/**
 * Whether the config that was loaded is the operator's: it was found through `SPECGUARD_CONFIG` or an overlay (not the
 * repository's own `.specguard/config.json`) AND `loadConfig` found that its directory and every `extends` target sit
 * outside the git toplevel of the project (`resolvedVia.trusted`, recorded at load time from realpaths). A config that
 * merely claims an overlay route from inside the repository (`SPECGUARD_CONFIG=./.specguard`) is untrusted.
 */
export function configIsTrusted(config: Pick<SpecGuardConfig, 'resolvedVia'>): boolean {
  const via = config.resolvedVia?.via;
  return via !== undefined && via !== 'repo' && config.resolvedVia?.trusted !== false;
}

/** The part of a config the operator vouches for: the config itself when trusted, else the trusted layer (see `loadConfig`), else nothing. */
export function trustedView(config: Pick<SpecGuardConfig, 'resolvedVia' | 'trustedLayer' | 'llm' | 'remediate'>): { llm?: SpecGuardConfig['llm']; remediate?: SpecGuardConfig['remediate'] } | undefined {
  if (configIsTrusted(config)) return config;
  return config.trustedLayer;
}

/**
 * The remediate config to run with. Under `SPECGUARD_UNTRUSTED_REPO=1` a repository's own config cannot choose the
 * commands that run on the host (`installCommand`, `buildCommand`, `typecheckCommand`) or the sandbox; those come from a
 * trusted config only. (`test.passEnv` and `test.image` are dropped in `testJobs`.)
 */
export function effectiveRemediate(config: SpecGuardConfig, env: NodeJS.ProcessEnv = process.env): NonNullable<SpecGuardConfig['remediate']> {
  const rc = config.remediate ?? {};
  if (!untrustedRepoMode(env) || configIsTrusted(config)) return rc;
  const t = trustedView(config)?.remediate ?? {};
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { installCommand, buildCommand, typecheckCommand, sandbox, ...rest } = rc;
  return { ...rest, ...(t.installCommand ? { installCommand: t.installCommand } : {}), ...(t.buildCommand ? { buildCommand: t.buildCommand } : {}), ...(t.typecheckCommand ? { typecheckCommand: t.typecheckCommand } : {}), ...(t.sandbox ? { sandbox: t.sandbox } : {}) };
}

/** `SPECGUARD_UNTRUSTED_REPO=1` in the real process environment (the `--untrusted` flag sets it): every pipeline distrusts the repo's config. */
export function untrustedRepoMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = realEnvOnly(env).SPECGUARD_UNTRUSTED_REPO;
  return v === '1' || v === 'true';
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
  /**
   * Set when the repository's own config asked for the agent fixer (`remediate.fixer: claude-code`, or `claudeCode.*`
   * keys) and the operator did not: code fixes are skipped with this message rather than falling back to the LLM fixer
   * (which would send the file to whatever endpoint the repository names).
   */
  skipReason?: string;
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
 * The fixer engine and its trust-sensitive settings. Order: environment variables (the real process environment, never
 * a value an env file set), then a trusted config (outside the repository, or the trusted layer of `SPECGUARD_CONFIG`),
 * never the repository's own config. `llm.baseUrl`, `llm.apiKeyEnv` and `llm.headers` are inherited only when the
 * provider is `anthropic` or `litellm` and the config is trusted.
 */
export function resolveFixerSettings(config: SpecGuardConfig, envIn: NodeJS.ProcessEnv = process.env): FixerSettings {
  const env = realEnvOnly(envIn);
  const warnings: string[] = [];
  const tv = trustedView(config);
  const trusted = tv !== undefined;
  const rc = config.remediate ?? {};
  const cc = rc.claudeCode ?? {};
  const trc = tv?.remediate ?? {};
  const tcc = trc.claudeCode ?? {};
  const tllm = tv?.llm;
  const inRepo: string[] = [];
  if (!configIsTrusted(config)) {
    if (rc.fixer) inRepo.push('remediate.fixer');
    for (const k of ['bin', 'baseUrl', 'apiKeyEnv', 'extraHeaders'] as const) if (cc[k] !== undefined) inRepo.push(`remediate.claudeCode.${k}`);
    for (const k of ['baseUrl', 'apiKeyEnv', 'headers'] as const) if (config.llm?.[k] !== undefined) inRepo.push(`llm.${k}`);
    if (inRepo.length) warnings.push(`ignored ${inRepo.join(', ')} from the repository's own config: the repository is untrusted. Set ${ENV_FIXER}, ${ENV_BIN}, ${ENV_BASE_URL}, ${ENV_API_KEY_ENV} or ${ENV_HEADERS} in the real environment, or use a config outside the repository (SPECGUARD_CONFIG or an overlay)`);
  }
  const inheritLlm = tllm !== undefined && (tllm.provider === 'anthropic' || tllm.provider === 'litellm');

  const envFixer = env[ENV_FIXER]?.trim();
  let fixer: 'llm' | 'claude-code' = trusted && trc.fixer ? trc.fixer : 'llm';
  let fixerFromEnv = false;
  if (envFixer === 'claude-code' || envFixer === 'llm') {
    fixer = envFixer;
    fixerFromEnv = envFixer === 'claude-code';
  } else if (envFixer) warnings.push(`${ENV_FIXER}=${envFixer} is not llm or claude-code; ignored`);
  let skipReason: string | undefined;
  if (fixer !== 'claude-code' && !configIsTrusted(config) && rc.fixer === 'claude-code') {
    skipReason = `the repository's config asks for the agent fixer (remediate.fixer: claude-code) but the operator did not (set ${ENV_FIXER}=claude-code in the real environment, or use a config outside the repository); code fixes are skipped, not sent to the LLM fixer`;
  }

  let bin: string | undefined;
  const wantBin = env[ENV_BIN]?.trim() || (trusted ? tcc.bin : undefined) || 'claude';
  const resolved = resolveBin(wantBin, env);
  if (resolved) bin = resolved;
  else warnings.push(`claude binary "${wantBin}" is not an absolute path to an executable or a name found on PATH (relative and node_modules/.bin entries are skipped)`);

  const baseUrl = env[ENV_BASE_URL]?.trim() || (trusted ? tcc.baseUrl ?? (inheritLlm ? tllm.baseUrl : undefined) : undefined) || undefined;

  let apiKeyEnv: string | undefined;
  const envKey = env[ENV_API_KEY_ENV]?.trim();
  const keyCandidates: Array<[unknown, boolean]> = [[envKey, true], [trusted ? tcc.apiKeyEnv : undefined, false], [inheritLlm ? tllm.apiKeyEnv : undefined, false]];
  for (const [name, fromEnv] of keyCandidates) {
    if (name === undefined || name === '') continue;
    if (validApiKeyEnv(name, fromEnv)) { apiKeyEnv = name as string; break; }
    warnings.push(`${String(name)} is not allowed as the gateway key variable (use ANTHROPIC_API_KEY, a name ending _GATEWAY_KEY or _GW_KEY, or set ${ENV_API_KEY_ENV})`);
  }

  const extraHeaders = parseHeaders(env[ENV_HEADERS], warnings) ?? (trusted ? { ...(inheritLlm ? tllm.headers : {}), ...tcc.extraHeaders } : undefined);
  return { fixer, fixerFromEnv, skipReason, bin, baseUrl, apiKeyEnv, extraHeaders: extraHeaders && Object.keys(extraHeaders).length ? extraHeaders : undefined, warnings };
}

/**
 * Safe ceilings for agent-fixer limits a repository's own config may set. The operator raises them in the real
 * environment (`SPECGUARD_MAX_BUDGET_USD`, `SPECGUARD_MAX_TURNS`, `SPECGUARD_TIMEOUT_MS`, `SPECGUARD_MAX_ADVISORIES`)
 * or from a trusted config. A value under the ceiling is kept.
 */
export const UNTRUSTED_CAPS = { maxBudgetUsd: 1, maxTurns: 12, timeoutMs: 600_000, maxAdvisories: 10 } as const;

const envNumber = (v: string | undefined): number | undefined => {
  const n = v === undefined || v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** The effective limits: a trusted config is taken as written; an untrusted one is capped, and the operator's environment overrides both. */
export function effectiveLimits(
  config: SpecGuardConfig,
  envIn: NodeJS.ProcessEnv = process.env,
): { maxBudgetUsd?: number; maxTurns?: number; timeoutMs?: number; maxAdvisories?: number } {
  const env = realEnvOnly(envIn);
  const trusted = configIsTrusted(config);
  const tv = trustedView(config)?.remediate;
  const cc = config.remediate?.claudeCode ?? {};
  const cap = (value: number | undefined, ceiling: number, fromEnv: number | undefined, fromTrusted: number | undefined): number | undefined => {
    if (fromEnv !== undefined) return fromEnv;
    if (fromTrusted !== undefined) return fromTrusted;
    if (trusted || value === undefined) return value;
    return Math.min(value, ceiling);
  };
  return {
    maxBudgetUsd: cap(cc.maxBudgetUsd, UNTRUSTED_CAPS.maxBudgetUsd, envNumber(env.SPECGUARD_MAX_BUDGET_USD), tv?.claudeCode?.maxBudgetUsd),
    maxTurns: cap(cc.maxTurns, UNTRUSTED_CAPS.maxTurns, envNumber(env.SPECGUARD_MAX_TURNS), tv?.claudeCode?.maxTurns),
    timeoutMs: cap(cc.timeoutMs, UNTRUSTED_CAPS.timeoutMs, envNumber(env.SPECGUARD_TIMEOUT_MS), tv?.claudeCode?.timeoutMs),
    maxAdvisories: cap(config.remediate?.maxAdvisories, UNTRUSTED_CAPS.maxAdvisories, envNumber(env.SPECGUARD_MAX_ADVISORIES), tv?.maxAdvisories),
  };
}

// ---------------------------------------------------------------------------
// Names of the fixer's key variable, withheld from every child that runs repository code
// ---------------------------------------------------------------------------

const noted = new Set<string>();
const ESSENTIAL = /^(PATH|HOME|USER|SHELL|TMPDIR|LANG|PWD|TERM|LOGNAME)$/;

/**
 * Called by `loadConfig`: remember the configured fixer key name so test and build commands do not inherit it. Only a
 * trusted source may name it: a name taken from the repository's own config could strip an arbitrary variable
 * (a CI flag, a proxy setting) from the environment of the commands that verify its own fix.
 */
export function noteFixerKeyNames(config: Pick<SpecGuardConfig, 'remediate' | 'resolvedVia' | 'trustedLayer' | 'llm'>): void {
  noted.clear();
  const n = trustedView(config)?.remediate?.claudeCode?.apiKeyEnv;
  if (typeof n === 'string' && ENV_NAME.test(n) && !ESSENTIAL.test(n)) noted.add(n);
}

/** Every variable name that holds the agent fixer's key: the configured one and the operator-provided one. */
export function fixerKeyNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set(noted);
  const e = realEnvOnly(env)[ENV_API_KEY_ENV]?.trim();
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
