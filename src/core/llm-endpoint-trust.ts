/**
 * Endpoint trust for the LLM layer. A config inside the repository being scanned is untrusted: for the security
 * pipelines (spec review in `security scan`, triage, fix, remediate), or for every pipeline when
 * `SPECGUARD_UNTRUSTED_REPO=1` (or `--untrusted`), the layer ignores that config's `llm.baseUrl`, `llm.headers` and
 * `llm.labelHeaderPrefix`, restricts `llm.apiKeyEnv` to the provider's default variable, and caps `llm.budget`.
 * The operator supplies them in the real environment (`SPECGUARD_LLM_BASE_URL`, `SPECGUARD_LLM_API_KEY_ENV`,
 * `SPECGUARD_LLM_HEADERS`, `SPECGUARD_LLM_MAX_USD`/`_MAX_CALLS`/`_MAX_TOKENS`) or a config outside the repository.
 * Every other pipeline keeps using the repository's config, so a self-hosted proxy in `llm.baseUrl` still works for
 * a trusted checkout. A runtime without `trust` (a server, a test) is the operator's.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { realEnvOnly } from './env.js';
import { untrustedRepoMode } from './fixer-trust.js';
import { DEFAULT_KEY_ENV } from './llm-provider-ids.js';
import type { LlmRuntime } from './llm-runtime.js';
import type { LlmBudget } from './types.js';

/** Pipelines whose input is the untrusted repository and whose output can change it. */
const SECURITY_PIPELINE = /^(security|remediate$|spec-review$)/;

/** Ceilings for the budget a repository's own config may set. */
export const UNTRUSTED_LLM_BUDGET_CAPS = { maxCalls: 200, maxTokens: 2_000_000, maxUsd: 5 } as const;

/** Whether the endpoint settings of `rt` must not be taken from its config for `pipeline`. */
export function endpointDistrusted(rt: LlmRuntime | null | undefined, pipeline: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!rt?.trust || rt.trust.trusted) return false;
  return untrustedRepoMode(env) || SECURITY_PIPELINE.test(pipeline);
}

export interface Endpoint {
  baseUrl?: string;
  headers?: Record<string, string>;
  labelHeaderPrefix?: string;
}

function parseHeaders(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
    }
  } catch {
    /* ignored */
  }
  return undefined;
}

/** The base URL, headers and label prefix to use: the config's, or (distrusted) the operator's. */
export function endpointFor(rt: LlmRuntime | null | undefined, pipeline: string, env: NodeJS.ProcessEnv = process.env): Endpoint {
  if (!rt) return {};
  if (!endpointDistrusted(rt, pipeline, env)) return { baseUrl: rt.llm.baseUrl, headers: rt.llm.headers, labelHeaderPrefix: rt.llm.labelHeaderPrefix };
  const real = realEnvOnly(env);
  const layer = rt.trust?.layer;
  return {
    baseUrl: real.SPECGUARD_LLM_BASE_URL?.trim() || layer?.baseUrl || undefined,
    headers: parseHeaders(real.SPECGUARD_LLM_HEADERS) ?? layer?.headers,
    labelHeaderPrefix: layer?.labelHeaderPrefix,
  };
}

/** The key variable to read: the requested one, or (distrusted) the operator's, else the provider's default. */
export function apiKeyEnvFor(rt: LlmRuntime | null | undefined, pipeline: string, provider: string, requested: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!endpointDistrusted(rt, pipeline, env)) return requested;
  const real = realEnvOnly(env);
  return real.SPECGUARD_LLM_API_KEY_ENV?.trim() || rt?.trust?.layer?.apiKeyEnv || (DEFAULT_KEY_ENV[provider] ?? '');
}

/** The budget to enforce: the config's, or (distrusted) capped, with the operator's environment or trusted layer taking precedence. */
export function budgetFor(rt: LlmRuntime | null | undefined, pipeline: string, env: NodeJS.ProcessEnv = process.env): LlmBudget | undefined {
  const own = rt?.llm.budget;
  if (!endpointDistrusted(rt, pipeline, env)) return own;
  const real = realEnvOnly(env);
  const num = (v: string | undefined): number | undefined => {
    const n = v === undefined || v.trim() === '' ? NaN : Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const layer = rt?.trust?.layer?.budget;
  const pick = (key: keyof typeof UNTRUSTED_LLM_BUDGET_CAPS, envName: string): number | undefined => {
    const e = num(real[envName]);
    if (e !== undefined) return e;
    if (layer?.[key] !== undefined) return layer[key];
    const v = own?.[key];
    return v === undefined ? undefined : Math.min(v, UNTRUSTED_LLM_BUDGET_CAPS[key]);
  };
  const out: LlmBudget = {};
  const maxCalls = pick('maxCalls', 'SPECGUARD_LLM_MAX_CALLS');
  const maxTokens = pick('maxTokens', 'SPECGUARD_LLM_MAX_TOKENS');
  const maxUsd = pick('maxUsd', 'SPECGUARD_LLM_MAX_USD');
  if (maxCalls !== undefined) out.maxCalls = maxCalls;
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  if (maxUsd !== undefined) out.maxUsd = maxUsd;
  return Object.keys(out).length ? out : undefined;
}
