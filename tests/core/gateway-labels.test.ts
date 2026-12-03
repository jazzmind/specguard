import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('ai', () => ({ generateText: vi.fn(), generateObject: vi.fn() }));
vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: vi.fn(() => (model: string) => ({ provider: 'anthropic', model })),
}));

import { createAnthropic } from '@ai-sdk/anthropic';
import { customHeadersEnv, labelHeaders, labelsFromEnv } from '../../src/core/gateway-labels.js';
import { buildLanguageModel } from '../../src/core/llm-providers.js';
import { scopeCallOptions } from '../../src/core/llm.js';
import {
  addRunSpend,
  configureLlm,
  resetLlmRuntime,
  runSpend,
  runWithLlmScope,
  withLlmLabels,
} from '../../src/core/llm-runtime.js';
import type { LlmConfig } from '../../src/core/types.js';

const llm = (extra: Partial<LlmConfig> = {}): LlmConfig => ({ provider: 'anthropic', model: 'm', apiKeyEnv: 'K', ...extra }) as LlmConfig;

describe('gateway labels', () => {
  beforeEach(() => {
    resetLlmRuntime();
    delete process.env.SPECGUARD_LLM_LABELS;
    delete process.env.SPECGUARD_RUN_ID;
  });
  afterEach(() => resetLlmRuntime());

  // [claims: capabilities/platform-foundation#gateway-label-sanitization]
  it('drops values with CR/LF, non-ASCII or over 128 chars, and cleans names', () => {
    const h = labelHeaders(
      { run: 'r1', repo: 'a\r\nX-Evil: 1', rule: 'x'.repeat(129), phase: 'café', item: 'x'.repeat(128) },
      { prefix: 'x-sg ' , static: { 'bad name!': 'ok', 'X-Static': 'a\nb' } },
    );
    expect(h).toEqual({ 'x-sgrun': 'r1', 'x-sgitem': 'x'.repeat(128), badname: 'ok' });
  });

  // [claims: capabilities/platform-foundation#gateway-label-sanitization]
  it('formats ANTHROPIC_CUSTOM_HEADERS lines with the same rules', () => {
    expect(customHeadersEnv({ 'x-specguard-run': 'r1', 'x-a': 'v', 'x-b': 'a\r\nInjected: 1', 'x-c': '' })).toBe('x-specguard-run: r1\nx-a: v');
    expect(customHeadersEnv({})).toBe('');
  });

  // [claims: capabilities/platform-foundation#gateway-call-labels]
  it('labelHeaders uses the default prefix', () => {
    expect(labelHeaders({ run: 'r', phase: 'fix' })).toEqual({ 'x-specguard-run': 'r', 'x-specguard-phase': 'fix' });
  });

  // [claims: capabilities/platform-foundation#gateway-call-labels]
  it('parses SPECGUARD_LLM_LABELS and SPECGUARD_RUN_ID', () => {
    expect(labelsFromEnv({ SPECGUARD_LLM_LABELS: 'run=abc;repo=r1; bogus=1;phase=' } as NodeJS.ProcessEnv)).toEqual({ run: 'abc', repo: 'r1' });
    expect(labelsFromEnv({ SPECGUARD_RUN_ID: '01X' } as NodeJS.ProcessEnv)).toEqual({ run: '01X' });
    expect(labelsFromEnv({ SPECGUARD_LLM_LABELS: 'run=a', SPECGUARD_RUN_ID: 'b' } as NodeJS.ProcessEnv)).toEqual({ run: 'a' });
    expect(labelsFromEnv({} as NodeJS.ProcessEnv)).toEqual({});
  });

  // [claims: capabilities/platform-foundation#gateway-call-labels]
  it('withLlmLabels keeps the parent spend, with or without a scope', () => {
    runWithLlmScope({ labels: { run: 'r' } }, () => {
      addRunSpend({ calls: 1 });
      withLlmLabels({ phase: 'fix' }, () => {
        expect(runSpend().calls).toBe(1);
        addRunSpend({ calls: 1 });
        withLlmLabels({ rule: 'q' }, () => {
          expect(scopeCallOptions('openai').headers).toEqual({ 'x-specguard-run': 'r', 'x-specguard-phase': 'fix', 'x-specguard-rule': 'q' });
        });
      });
      expect(runSpend().calls).toBe(2);
    });
    addRunSpend({ calls: 5 });
    withLlmLabels({ run: 'z' }, () => addRunSpend({ calls: 1 }));
    expect(runSpend().calls).toBe(6);
  });

  // [claims: capabilities/platform-foundation#gateway-call-labels]
  it('scopeCallOptions sends static + label + env headers per provider, none for bedrock', () => {
    configureLlm({ rootDir: '.', llm: llm({ headers: { 'x-team': 't' }, labelHeaderPrefix: 'x-sg-' }) });
    process.env.SPECGUARD_LLM_LABELS = 'repo=r1';
    withLlmLabels({ run: 'r' }, () => {
      for (const p of ['anthropic', 'openai', 'litellm', 'xai', 'cursor']) {
        expect(scopeCallOptions(p).headers).toMatchObject({ 'x-team': 't', 'x-sg-run': 'r', 'x-sg-repo': 'r1' });
      }
      expect(scopeCallOptions('bedrock-iam')).toEqual({});
      expect(scopeCallOptions('bedrock-mantle').headers).toBeUndefined();
    });
    // Existing behaviour: tags and user are unchanged.
    runWithLlmScope({ user: 'u', tags: ['a', 'b'] }, () => {
      expect(scopeCallOptions('litellm').headers).toMatchObject({ 'x-litellm-tags': 'a,b', 'x-team': 't' });
      expect(scopeCallOptions('anthropic').providerOptions).toEqual({ anthropic: { metadata: { userId: 'u' } } });
      expect(scopeCallOptions('anthropic').headers?.['x-litellm-tags']).toBeUndefined();
    });
    configureLlm({ rootDir: '.', llm: llm() });
    delete process.env.SPECGUARD_LLM_LABELS;
    expect(scopeCallOptions('anthropic')).toEqual({});
  });

  // [claims: capabilities/platform-foundation#anthropic-base-url]
  it('passes llm.baseUrl to createAnthropic, and nothing when unset', () => {
    buildLanguageModel({ provider: 'anthropic', model: 'm', apiKey: 'k', baseURL: 'https://gw.example/v1' });
    expect(createAnthropic).toHaveBeenLastCalledWith({ apiKey: 'k', baseURL: 'https://gw.example/v1' });
    buildLanguageModel({ provider: 'anthropic', model: 'm', apiKey: 'k' });
    expect(createAnthropic).toHaveBeenLastCalledWith({ apiKey: 'k' });
  });
});
