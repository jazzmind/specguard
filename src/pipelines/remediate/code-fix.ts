/**
 * LLM-backed code fixer for Semgrep findings. Only the file named by the finding is sent and
 * patched; the LLM layer's budget and replay provider apply.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { z } from 'zod';

import { untrusted } from '../../core/untrusted.js';
import { llmGenerateObject } from '../../core/llm.js';
import type { SpecGuardConfig } from '../../core/types.js';
import { renderFeedback, type CodeFixer } from './apply.js';
import { effectiveLimits, resolveFixerSettings } from '../../core/fixer-trust.js';
import { claudeCodeFixer } from './claude-code-fix.js';

const FixSchema = z.object({
  fixable: z.boolean(),
  /** The complete new file content. Required when fixable. */
  content: z.string().optional(),
  explanation: z.string().default(''),
});

export function llmCodeFixer(config: SpecGuardConfig): CodeFixer {
  return async (issue, content, ctx) => {
    const out = await llmGenerateObject({
      provider: config.llm.provider,
      model: config.llm.model,
      apiKeyEnv: config.llm.apiKeyEnv,
      pipeline: 'remediate',
      temperature: 0,
      maxTokens: 8000,
      system:
        'You fix one static-analysis finding with the smallest possible change. Keep behavior identical for every other input. Never edit tests. Return the complete file or set fixable=false.',
      prompt: `Finding ${issue.ruleId} at ${issue.path}:${issue.line ?? '?'} (${issue.severity}): ${untrusted('finding', issue.message)}\n\n${ctx?.feedback ? `${renderFeedback(ctx.feedback)}\n\n` : ''}File ${issue.path}:\n${content}`,
      schema: FixSchema,
    });
    return out.fixable && out.content ? out.content : null;
  };
}

const warnedConfig = new Set<string>();

/**
 * The configured code fixer. The engine and the trust-sensitive settings (binary, endpoint, key variable, headers) come
 * only from environment variables or a config outside the repository (see `resolveFixerSettings`); non-sensitive keys
 * (model) are read from any config; turns, budget and timeout from an untrusted config are capped (`effectiveLimits`). `llm.model` is inherited when the provider is `anthropic`
 * or `litellm`.
 */
export function resolveCodeFixer(config: SpecGuardConfig, env: NodeJS.ProcessEnv = process.env): CodeFixer {
  const st = resolveFixerSettings(config, env);
  for (const w of st.warnings) {
    if (warnedConfig.has(w)) continue;
    warnedConfig.add(w);
    process.stderr.write(`[warn] claude-code fixer: ${w}\n`);
  }
  if (st.skipReason) {
    const w = `code fixes skipped: ${st.skipReason}`;
    if (!warnedConfig.has(w)) {
      warnedConfig.add(w);
      process.stderr.write(`[warn] claude-code fixer: ${w}\n`);
    }
    return async () => null;
  }
  if (st.fixer !== 'claude-code') return llmCodeFixer(config);
  if (!st.bin) return async () => null;
  const cc = config.remediate?.claudeCode ?? {};
  const limits = effectiveLimits(config, env);
  const inherit = config.llm?.provider === 'anthropic' || config.llm?.provider === 'litellm';
  return claudeCodeFixer({
    model: cc.model ?? (inherit ? config.llm.model : undefined),
    maxTurns: limits.maxTurns,
    maxBudgetUsd: limits.maxBudgetUsd,
    timeoutMs: limits.timeoutMs,
    bin: st.bin,
    baseUrl: st.baseUrl,
    apiKeyEnv: st.apiKeyEnv,
    extraHeaders: st.extraHeaders,
  });
}
