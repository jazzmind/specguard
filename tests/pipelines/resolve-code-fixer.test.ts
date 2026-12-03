import { beforeEach, describe, expect, it, vi } from 'vitest';

const generate = vi.fn();
vi.mock('../../src/core/llm.js', () => ({ llmGenerateObject: (...a: unknown[]) => generate(...a) }));

import { withLlmLabels, currentLlmLabels } from '../../src/core/llm-runtime.js';
import type { SpecGuardConfig } from '../../src/core/types.js';
import { resolveCodeFixer } from '../../src/pipelines/remediate/code-fix.js';
import { itemLabels } from '../../src/pipelines/remediate/index.js';
import type { PlanItem, SastIssue } from '../../src/pipelines/remediate/types.js';

const issue: SastIssue = { kind: 'sast', ruleId: 'js.sql-injection', path: 'src/a.ts', line: 1, message: 'm', severity: 'high', cwe: ['CWE-89'] };
const cfg = (remediate?: object) => ({ llm: { provider: 'anthropic', model: 'm1', apiKeyEnv: 'K' }, remediate }) as unknown as SpecGuardConfig;

beforeEach(() => generate.mockReset());

describe('resolveCodeFixer [claude-code-fixer]', () => {
  // [claims: capabilities/security-and-remediation#claude-code-fixer]
  it('defaults to the LLM fixer: one structured call, returning the new content or null', async () => {
    generate.mockResolvedValueOnce({ fixable: true, content: 'NEW', explanation: '' });
    expect(await resolveCodeFixer(cfg())(issue, 'OLD')).toBe('NEW');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toMatchObject({ provider: 'anthropic', model: 'm1', pipeline: 'remediate' });
    generate.mockResolvedValueOnce({ fixable: false, explanation: 'no' });
    expect(await resolveCodeFixer(cfg({ fixer: 'llm' }))(issue, 'OLD')).toBeNull();
  });

  // [claims: capabilities/security-and-remediation#claude-code-fixer]
  it('claude-code does not call the LLM layer', async () => {
    // No ctx.root, so the agent fixer declines without spawning anything.
    expect(await resolveCodeFixer(cfg({ fixer: 'claude-code' }), { SPECGUARD_FIXER: 'claude-code' })(issue, 'OLD')).toBeNull();
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('itemLabels', () => {
  // [claims: capabilities/security-and-remediation#claude-code-fixer]
  it('names the phase, rule, category, severity and item, and reaches AI calls in scope', () => {
    const item = { branch: 'specguard-remediate/js-sql', changeType: 'code', issue, advisories: [] } as unknown as PlanItem;
    const l = itemLabels(item, 'run-1');
    expect(l).toEqual({ phase: 'fix', run: 'run-1', remediation: 'run-1', rule: 'js.sql-injection', category: 'injection', severity: 'high', item: 'js-sql' });
    expect(withLlmLabels(l, () => currentLlmLabels())).toMatchObject({ category: 'injection', phase: 'fix' });
    const dep = { branch: 'x/dep-1', changeType: 'dependency', advisories: [{ id: 'GHSA-1', severity: 'moderate' }] } as unknown as PlanItem;
    expect(itemLabels(dep, 'r')).toMatchObject({ rule: 'GHSA-1', category: 'vulnerable-dependency', severity: 'moderate' });
  });
});
