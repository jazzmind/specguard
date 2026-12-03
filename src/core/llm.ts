/**
 * LLM adapter — the single chokepoint for all LLM access in SpecGuard.
 *
 * Pipelines MUST route through `llmGenerateText` / `llmGenerateObject` rather
 * than importing `ai` or provider SDKs directly. This module selects the
 * provider from config and resolves the API key from the environment, and adds:
 * per-pipeline model overrides, a fallback chain, timeout and retry with
 * backoff, a usage log, a hard spend cap, and a replay provider so CI and tests
 * run deterministically and offline.
 *
 * Security: the resolved API key value is never logged or included in any
 * error message — only the *name* of the env var may appear in diagnostics.
 *
 * Spec: specs/capabilities/platform-foundation.md
 */

import { asSchema, generateText, generateObject, type LanguageModel } from 'ai';
import path from 'node:path';
import type { ZodType } from 'zod';

import {
  AgentWorkPendingError,
  detectHostAgent,
  notePending,
  readAgentRequest,
  recordedAnswer,
  refOfRequest,
  rejectAnswer,
  removeAgentRequest,
  writeAgentRequest,
} from './agent-work.js';
import { SpecGuardError } from './errors.js';
import { createSecretRedactor } from './redact.js';
import { ExitCode } from './exit-codes.js';
import { loadReplay, previewOf, replayKey, saveReplay, type ReplayKind } from './llm-replay.js';
import {
  addRunSpend,
  currentLlmScope,
  currentLlmLabels,
  currentPipeline,
  getLlmRuntime,
  markBudgetExceeded,
  recordMode,
  runSpend,
} from './llm-runtime.js';
import { estimateUsd, priceFor, recordUsage } from './llm-usage.js';
import { KEYLESS_PROVIDERS } from './llm-provider-ids.js';
import { labelHeaders, labelsFromEnv } from './gateway-labels.js';
import { buildLanguageModel } from './llm-providers.js';
import { apiKeyEnvFor, budgetFor, endpointFor } from './llm-endpoint-trust.js';
import type { LlmTarget, LlmTier } from './types.js';

export {
  configureLlm,
  resetLlmRuntime,
  runWithLlmScope,
  runWithPipeline,
  setDefaultPipeline,
  setRecordMode,
  budgetExceededMessage,
  withLlmLabels,
} from './llm-runtime.js';

/** Options shared by all LLM generation calls. */
export interface LlmTextOpts {
  provider: string;
  model: string;
  system?: string;
  prompt: string;
  /** Name of the env var holding the API key. The value is never logged. */
  apiKeyEnv: string;
  maxTokens?: number;
  temperature?: number;
  /**
   * Optional image buffers (PNG/JPEG) sent as multimodal content alongside the
   * text prompt. When present the call switches from `prompt:` to `messages:`
   * so the images precede the text in the user turn, matching vision model
   * expectations (Anthropic, OpenAI gpt-4o).
   *
   * LiteLLM passthrough: multimodal support depends on the proxied model.
   */
  images?: Buffer[];
  /** Pipeline name for overrides and the usage log. Default: the running command. */
  pipeline?: string;
  /**
   * `false`: never hand this call to the host coding agent. For calls a hook makes on its own, which must not leave
   * request files behind: with no key they fail as they always did. Default: true.
   */
  hostAgent?: boolean;
}

/** Options for schema-validated structured generation. */
export interface LlmObjectOpts<T> extends LlmTextOpts {
  schema: ZodType<T>;
}

/** Thrown for every call once `llm.budget` is reached. The CLI exits with code 8. */
export class LlmBudgetExceededError extends SpecGuardError {
  constructor(message: string) {
    super(message, ExitCode.BudgetExceeded);
    this.name = 'LlmBudgetExceededError';
  }
}

/** Thrown when `provider` is `none`: the run is deterministic-only. */
export class LlmDisabledError extends SpecGuardError {
  constructor(what = 'this step') {
    super(
      `The LLM is disabled (llm.provider is "none"), so ${what} cannot run. ` +
        'Use a deterministic-only command, or set llm.provider to a real provider or "replay".',
      ExitCode.InternalError,
    );
    this.name = 'LlmDisabledError';
  }
}

/** Thrown by the replay provider when no recording matches the request. */
export class ReplayMissError extends SpecGuardError {
  constructor(public readonly hash: string, dir: string) {
    super(
      `No recorded LLM response for request ${hash.slice(0, 16)} in ${dir}. ` +
        'Re-run once with --record and a real provider to record it.',
      ExitCode.InternalError,
    );
    this.name = 'ReplayMissError';
  }
}

/**
 * Build an ai-sdk model instance for the given provider, resolving the API key
 * from `process.env[apiKeyEnv]`.
 *
 * Exported so the missing-key path is unit-testable. Throws `SpecGuardError`
 * when the env var is unset/empty or the provider is unknown. The thrown
 * message never contains the key value.
 */
export function resolveModel(provider: string, model: string, apiKeyEnvIn: string, pipeline: string = currentPipeline()): LanguageModel {
  // Under a repository's own config the endpoint and key variable come from the operator (see llm-endpoint-trust.ts).
  const apiKeyEnv = apiKeyEnvFor(getLlmRuntime(), pipeline, provider, apiKeyEnvIn);
  const apiKey = process.env[apiKeyEnv];

  if (provider === 'none') throw new LlmDisabledError();
  if (provider === 'replay') {
    throw new SpecGuardError('The replay provider serves recordings and has no model.', ExitCode.InternalError);
  }
  if (provider === 'host') {
    throw new SpecGuardError('The host provider hands requests to the coding agent and has no model.', ExitCode.InternalError);
  }

  // LiteLLM may have no key. Bedrock IAM and Mantle use the AWS credential chain.
  if (!KEYLESS_PROVIDERS.has(provider) && !apiKey) {
    throw new SpecGuardError(
      `Missing API key: environment variable \`${apiKeyEnv}\` is not set or empty. ` +
        `Set it to your ${provider === 'cursor' ? 'xAI' : provider} API key.`,
      ExitCode.InternalError,
    );
  }

  return buildLanguageModel({ provider, model, apiKey, baseURL: endpointFor(getLlmRuntime(), pipeline).baseUrl });
}

// ---------------------------------------------------------------------------
// Targets, retries, budget
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

/** Pipelines that use a named tier when `llm.models` defines it and the pipeline has no override of its own. */
const DEFAULT_PIPELINE_TIERS: Record<string, LlmTier> = {
  summarize: 'fast',
  docs: 'fast',
  history: 'fast',
  cluster: 'frontier',
  'spec-review': 'frontier',
  'security-triage': 'fast',
};

/**
 * The ordered targets for one call: the primary, then the fallbacks. The primary is the call's own
 * target, replaced by the pipeline's tier model, replaced in turn by the pipeline's explicit override.
 */
export function resolveTargets(opts: Pick<LlmTextOpts, 'provider' | 'model' | 'apiKeyEnv' | 'pipeline'>): LlmTarget[] {
  const rt = getLlmRuntime();
  const pipeline = opts.pipeline ?? currentPipeline();
  const override = rt?.llm.pipelines?.[pipeline];
  const tier = override?.tier ?? DEFAULT_PIPELINE_TIERS[pipeline];
  const tiered = tier ? rt?.llm.models?.[tier] : undefined;
  const primary: LlmTarget = {
    provider: override?.provider ?? tiered?.provider ?? opts.provider,
    model: override?.model ?? tiered?.model ?? opts.model,
    apiKeyEnv: override?.apiKeyEnv ?? tiered?.apiKeyEnv ?? opts.apiKeyEnv,
  };
  const chain = override?.fallback ?? rt?.llm.fallback ?? [];
  return [primary, ...chain];
}

function retryable(err: unknown): boolean {
  if (err instanceof SpecGuardError) return false;
  const e = err as { isRetryable?: boolean; statusCode?: number; status?: number; name?: string; code?: string; cause?: unknown };
  if (e.isRetryable === true) return true;
  const status = e.statusCode ?? e.status;
  if (status === 408 || status === 409 || status === 429 || (typeof status === 'number' && status >= 500)) return true;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  const code = e.code ?? (e.cause as { code?: string } | undefined)?.code;
  if (code && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_.*)$/.test(code)) return true;
  return false;
}

/** Sleep seam: tests replace it to avoid real waiting. */
export const llmClock = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  random: (): number => Math.random(),
};

function backoffDelay(attempt: number, baseMs: number): number {
  if (baseMs <= 0) return 0;
  const exp = Math.min(MAX_BACKOFF_MS, baseMs * 2 ** attempt);
  return Math.round(exp / 2 + (llmClock.random() * exp) / 2);
}

function checkBudget(pipeline: string, projectedInputTokens: number): void {
  const budget = budgetFor(getLlmRuntime(), pipeline);
  if (!budget) return;
  const spent = runSpend();
  const fail = (what: string): never => {
    const message = `LLM budget exceeded (${what}). Raise llm.budget in .specguard/config.json or run fewer pipelines. Pipeline: ${pipeline}.`;
    markBudgetExceeded(message);
    throw new LlmBudgetExceededError(message);
  };
  if (budget.maxCalls !== undefined && spent.calls >= budget.maxCalls) fail(`${spent.calls} of ${budget.maxCalls} calls`);
  if (budget.maxTokens !== undefined && spent.tokens + projectedInputTokens > budget.maxTokens) {
    fail(`${spent.tokens} of ${budget.maxTokens} tokens`);
  }
  if (budget.maxUsd !== undefined && spent.usd >= budget.maxUsd) {
    fail(`$${spent.usd.toFixed(4)} of $${budget.maxUsd.toFixed(2)}`);
  }
}

interface CallResult<T> {
  value: T;
  inputTokens: number;
  outputTokens: number;
}

function usageOf(usage: unknown): { inputTokens: number; outputTokens: number } {
  const u = (usage ?? {}) as { inputTokens?: number; outputTokens?: number; promptTokens?: number; completionTokens?: number };
  return { inputTokens: u.inputTokens ?? u.promptTokens ?? 0, outputTokens: u.outputTokens ?? u.completionTokens ?? 0 };
}

/** Run one attempt chain (first try plus retries) against one target. */
async function attemptTarget<T>(
  target: LlmTarget,
  pipeline: string,
  projectedInputTokens: number,
  exec: (model: LanguageModel, signal: AbortSignal, target: LlmTarget) => Promise<CallResult<T>>,
): Promise<{ result: CallResult<T> }> {
  const rt = getLlmRuntime();
  const retries = rt?.llm.retries ?? DEFAULT_RETRIES;
  const timeoutMs = rt?.llm.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const backoffMs = rt?.llm.backoffMs ?? DEFAULT_BACKOFF_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    checkBudget(pipeline, projectedInputTokens);
    const model = resolveModel(target.provider, target.model, target.apiKeyEnv ?? '', pipeline);
    try {
      const result = await exec(model, AbortSignal.timeout(timeoutMs), target);
      return { result };
    } catch (err) {
      lastError = err;
      if (err instanceof SpecGuardError || !retryable(err) || attempt === retries) break;
      await llmClock.sleep(backoffDelay(attempt, backoffMs));
    }
  }
  throw lastError;
}

function account(target: LlmTarget, pipeline: string, inputTokens: number, outputTokens: number): void {
  const rt = getLlmRuntime();
  const price = priceFor(target.model, rt?.llm.pricing);
  const usd = estimateUsd(inputTokens, outputTokens, price);
  addRunSpend({ calls: 1, tokens: inputTokens + outputTokens, usd });
  const scope = currentLlmScope();
  if (scope?.onUsage) {
    try {
      scope.onUsage({ pipeline, model: target.model, inputTokens, outputTokens, estimatedUsd: usd, unpriced: !price, ...(scope.user ? { user: scope.user } : {}) });
    } catch {
      /* usage reporting must never fail a call */
    }
  }
  if (rt) {
    recordUsage(rt.rootDir, pipeline, target.model, {
      calls: 1,
      inputTokens,
      outputTokens,
      estimatedUsd: usd,
      unpricedCalls: price ? 0 : 1,
    });
  }
}

function replayDir(): string {
  const rt = getLlmRuntime();
  const dir = rt?.llm.replay?.dir ?? path.join('.specguard', 'replay');
  return path.isAbsolute(dir) ? dir : path.resolve(rt?.rootDir ?? process.cwd(), dir);
}

/**
 * Whether a call goes to the host coding agent: `llm.provider: "host"`, or a keyed provider whose key is not
 * set while running inside an agent (an agent with no API key is the whole point of the host provider).
 * Bedrock IAM and Mantle stay on the model: they authenticate with AWS credentials, not an API key.
 */
export function usesHostAgent(target: LlmTarget, opts?: Pick<LlmTextOpts, 'hostAgent'>): boolean {
  if (opts?.hostAgent === false) return false;
  if (target.provider === 'host') return true;
  if (target.provider === 'none' || target.provider === 'replay' || KEYLESS_PROVIDERS.has(target.provider)) return false;
  return !process.env[target.apiKeyEnv ?? ''] && detectHostAgent();
}

/**
 * Serve a call from the host agent: a recorded answer that passes the pipeline's schema is returned; a missing one
 * writes a request file and raises `AgentWorkPendingError`; an answer that fails the schema is set aside with the
 * reason, and the request is asked again.
 */
async function hostCall<T>(
  kind: ReplayKind,
  opts: LlmTextOpts,
  hash: string,
  pipeline: string,
  fromReplay: (recorded: unknown) => T,
  schema?: ZodType<unknown>,
): Promise<T> {
  if (opts.images && opts.images.length > 0) {
    throw new SpecGuardError(
      'This step sends images, which the host agent cannot be handed through a request file. Set an API key (and llm.provider) for it, or skip it.',
      ExitCode.InternalError,
    );
  }
  const rt = getLlmRuntime();
  const rootDir = rt?.rootDir ?? process.cwd();
  const dir = replayDir();
  const recorded = recordedAnswer(dir, hash);
  let rejection: string | undefined;
  if (recorded !== null) {
    try {
      const value = fromReplay(recorded);
      removeAgentRequest(rootDir, hash);
      if (rt) recordUsage(rt.rootDir, pipeline, 'host', { replayedCalls: 1 });
      return value;
    } catch (err) {
      rejection = err instanceof Error ? err.message : String(err);
      rejectAnswer(rootDir, dir, hash, rejection);
    }
  }
  const existing = readAgentRequest(rootDir, hash);
  if (existing && !rejection) {
    // Still waiting: keep the request as it was (and any earlier refusal) rather than rewriting it.
    const ref = refOfRequest(rootDir, existing);
    notePending(ref);
    throw new AgentWorkPendingError([ref]);
  }
  const jsonSchema = kind === 'object' && schema ? await asSchema(schema).jsonSchema : undefined;
  const ref = writeAgentRequest(rootDir, dir, {
    hash,
    kind,
    pipeline,
    ...(opts.system !== undefined ? { system: opts.system } : {}),
    prompt: opts.prompt,
    ...(jsonSchema !== undefined ? { jsonSchema } : {}),
    ...(rejection ? { rejection } : {}),
  });
  notePending(ref);
  throw new AgentWorkPendingError([ref]);
}

/** The shared call path: replay, host, none, budget, retries, fallback, usage, recording. */
async function invoke<T>(
  kind: ReplayKind,
  opts: LlmTextOpts,
  exec: (model: LanguageModel, signal: AbortSignal, target: LlmTarget) => Promise<CallResult<T>>,
  fromReplay: (recorded: unknown) => T,
  schema?: ZodType<unknown>,
): Promise<T> {
  const pipeline = opts.pipeline ?? currentPipeline();
  const rt = getLlmRuntime();
  const targets = resolveTargets(opts);
  const primary = targets[0];

  if (primary.provider === 'none') throw new LlmDisabledError();

  if (opts.images && opts.images.length > 0 && rt?.llm.allowImages === false) {
    throw new SpecGuardError(
      'This call carries images but llm.allowImages is false. Remove the images or set llm.allowImages to true.',
      ExitCode.InternalError,
    );
  }

  const hash = replayKey(kind, opts.system, opts.prompt, opts.images);

  if (usesHostAgent(primary, opts)) return hostCall(kind, opts, hash, pipeline, fromReplay, schema);

  if (primary.provider === 'replay') {
    const dir = replayDir();
    const record = loadReplay(dir, hash);
    if (!record) throw new ReplayMissError(hash, dir);
    if (rt) recordUsage(rt.rootDir, pipeline, 'replay', { replayedCalls: 1 });
    return fromReplay(record.response);
  }

  const projectedInput = Math.ceil(((opts.system?.length ?? 0) + opts.prompt.length) / 4);
  let lastError: unknown;
  const errors: string[] = [];
  for (const target of targets) {
    if (target.provider === 'none' || target.provider === 'replay' || target.provider === 'host') continue;
    try {
      const { result } = await attemptTarget(target, pipeline, projectedInput, exec);
      account(target, pipeline, result.inputTokens, result.outputTokens);
      if (recordMode()) {
        saveReplay(replayDir(), {
          kind,
          hash,
          // The preview is for people reading the recording, which is committed: no credentials in it.
          promptPreview: createSecretRedactor().text(previewOf(opts.prompt)),
          provider: target.provider,
          model: target.model,
          recordedAt: new Date().toISOString(),
          response: result.value,
        });
      }
      return result.value;
    } catch (err) {
      lastError = err;
      if (err instanceof LlmBudgetExceededError || err instanceof LlmDisabledError) throw err;
      errors.push(`${target.provider}/${target.model}: ${(err as Error).message ?? String(err)}`);
    }
  }
  if (targets.length > 1 && errors.length > 1) {
    throw new SpecGuardError(`All LLM targets failed. ${errors.join(' | ')}`, ExitCode.InternalError, lastError);
  }
  throw lastError ?? new SpecGuardError('No LLM target is usable for this call (host-agent calls are off here, and the provider is "host").', ExitCode.InternalError);
}

/**
 * Who a call is for, in the form each provider takes it. A gateway (LiteLLM) attributes spend by the OpenAI-style
 * `user` field and the `x-litellm-tags` header; Anthropic takes `metadata.user_id`.
 */
export function scopeCallOptions(provider: string, pipeline: string = currentPipeline()): { providerOptions?: Record<string, Record<string, unknown>>; headers?: Record<string, string> } {
  const scope = currentLlmScope();
  // SigV4 signs the request. Extra headers are omitted so they cannot sit outside the signature.
  if (provider === 'bedrock-iam') return {};
  const endpoint = endpointFor(getLlmRuntime(), pipeline);
  const attribution = provider === 'bedrock-mantle' ? {} : labelHeaders({ ...labelsFromEnv(), ...currentLlmLabels() }, { prefix: endpoint.labelHeaderPrefix, static: endpoint.headers });
  const gatewayHeaders = provider === 'anthropic' || provider === 'bedrock-mantle' ? attribution : { ...(scope?.tags?.length ? { 'x-litellm-tags': scope.tags.join(',') } : {}), ...attribution };
  const headers = Object.keys(gatewayHeaders).length ? { headers: gatewayHeaders } : {};
  if (provider === 'anthropic') {
    return { ...(scope?.user ? { providerOptions: { anthropic: { metadata: { userId: scope.user } } } } : {}), ...headers };
  }
  const openaiUser = scope?.user ? { providerOptions: { openai: { user: scope.user } } } : {};
  return { ...openaiUser, ...headers };
}

function userMessages(opts: LlmTextOpts) {
  return [
    {
      role: 'user' as const,
      content: [
        ...(opts.images ?? []).map((image) => ({ type: 'image' as const, image })),
        { type: 'text' as const, text: opts.prompt },
      ],
    },
  ];
}

/**
 * The prompt and system message with credentials masked. Every model call passes through here, so a key that was in a
 * spec, a diff, a fetched page or an imported document does not leave the machine, whichever pipeline asked. The masks
 * are the built-in credential ones (JWTs, bearer and basic tokens, provider API keys, private keys, `password=` values)
 * plus `llm.redactPatterns`; `llm.redactPrompts: false` turns it off. A bad custom pattern is skipped, never fatal.
 */
export function redactedCall<T extends LlmTextOpts>(opts: T): T {
  const rt = getLlmRuntime();
  if (rt?.llm.redactPrompts === false) return opts;
  const secrets = createSecretRedactor();
  const custom: RegExp[] = [];
  for (const source of rt?.llm.redactPatterns ?? []) {
    try {
      custom.push(new RegExp(source, 'gi'));
    } catch {
      /* skip a pattern that is not a regular expression */
    }
  }
  const mask = (text: string): string => custom.reduce((out, re) => out.replace(re, '[REDACTED]'), secrets.text(text));
  return { ...opts, prompt: mask(opts.prompt), ...(opts.system !== undefined ? { system: mask(opts.system) } : {}) };
}

/** Generate free-form text from the configured provider/model. */
export async function llmGenerateText(raw: LlmTextOpts): Promise<string> {
  const opts = redactedCall(raw);
  return invoke<string>(
    'text',
    opts,
    async (model, abortSignal, target) => {
      const common = {
        model,
        system: opts.system,
        maxOutputTokens: opts.maxTokens,
        temperature: opts.temperature,
        abortSignal,
        ...(scopeCallOptions(target.provider, opts.pipeline ?? currentPipeline()) as object),
      };
      const res =
        opts.images && opts.images.length > 0
          ? await generateText({ ...common, messages: userMessages(opts) })
          : await generateText({ ...common, prompt: opts.prompt });
      return { value: res.text, ...usageOf((res as { usage?: unknown }).usage) };
    },
    (recorded) => String(recorded),
  );
}

/** The object in a model reply that was not clean JSON: code fences and chatter around it removed, then checked against the schema. */
export function salvageObject<T>(text: string | undefined, schema: ZodType<T>): { ok: true; value: T } | { ok: false; reason: string } {
  if (!text?.trim()) return { ok: false, reason: 'the reply was empty' };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  const from = body.indexOf('{');
  const to = body.lastIndexOf('}');
  if (from < 0 || to <= from) return { ok: false, reason: 'the reply held no JSON object' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(from, to + 1));
  } catch (err) {
    return { ok: false, reason: `the reply was not valid JSON (${(err as Error).message})` };
  }
  const checked = schema.safeParse(parsed);
  return checked.success ? { ok: true, value: checked.data } : { ok: false, reason: `the reply did not match the expected structure (${checked.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')})` };
}

const MAX_RETRY_TOKENS = 32000;

/** Generate a structured object validated against a Zod schema. */
export async function llmGenerateObject<T>(raw: LlmObjectOpts<T>): Promise<T> {
  const opts = redactedCall(raw);
  return invoke<T>(
    'object',
    opts,
    async (model, abortSignal, target) => {
      const run = async (maxOutputTokens: number | undefined): Promise<{ value: T; inputTokens: number; outputTokens: number }> => {
        const common = {
          model,
          schema: opts.schema,
          system: opts.system,
          maxOutputTokens,
          temperature: opts.temperature,
          abortSignal,
          ...(scopeCallOptions(target.provider, opts.pipeline ?? currentPipeline()) as object),
        };
        try {
          const res =
            opts.images && opts.images.length > 0
              ? await generateObject({ ...common, messages: userMessages(opts) })
              : await generateObject({ ...common, prompt: opts.prompt });
          return { value: res.object as T, ...usageOf((res as { usage?: unknown }).usage) };
        } catch (err) {
          // Matched by name: the SDK's class is not importable from every build of it.
          if ((err as { name?: string } | null)?.name !== 'AI_NoObjectGeneratedError') throw err;
          const bad = err as unknown as { text?: string; finishReason?: string; usage?: unknown };
          // The model answered, but not in a form the SDK accepts: use what is usable, give a cut-off reply more room once, else say why.
          const usage = usageOf(bad.usage);
          const salvaged = salvageObject(bad.text, opts.schema as ZodType<T>);
          if (salvaged.ok) return { value: salvaged.value, ...usage };
          const cutOff = bad.finishReason === 'length';
          if (cutOff && maxOutputTokens && maxOutputTokens < MAX_RETRY_TOKENS) return run(Math.min(maxOutputTokens * 2, MAX_RETRY_TOKENS));
          throw new SpecGuardError(
            `${target.provider}/${target.model} did not return a usable structured answer: ${salvaged.reason}.` +
              (cutOff ? ` The reply was cut off at the output limit (${maxOutputTokens ?? 'default'} tokens); narrow the request or use a model with a larger output limit.` : '') +
              (bad.text ? ` Start of the reply: ${createSecretRedactor().text(bad.text.slice(0, 200)).replace(/\s+/g, ' ')}` : ''),
            ExitCode.InternalError,
            err,
          );
        }
      };
      return run(opts.maxTokens);
    },
    (recorded) => opts.schema.parse(recorded),
    opts.schema as ZodType<unknown>,
  );
}
