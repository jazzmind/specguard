import { describe, expect, it, vi } from 'vitest';

import { autoMergeDecision, type AutoMergeInput } from '../../src/core/auto-merge-policy.js';
import type { SpecGuardConfig } from '../../src/core/types.js';

vi.mock('../../src/core/spec-graph.js', () => ({ buildSpecGraph: () => Promise.reject(new Error('spec tree unreadable')) }));

const { intentApprovedFromRepo } = await import('../../src/pipelines/remediate/gate-inputs.js');

describe('intent lookup failure [auto-merge-gate]', () => {
  // [claims: capabilities/auto-merge-gate#remediate-supplies-intent]
  it('supplies no intent when the history or the spec tree cannot be read, and the policy refuses', async () => {
    const config = { apps: [], rootDir: '/nowhere' } as unknown as SpecGuardConfig;
    expect(await intentApprovedFromRepo(config, [{ claims: ['capabilities/a#one'] }], undefined)).toBeUndefined();
    const lookup = await intentApprovedFromRepo(config, [{ claims: ['capabilities/a#one'] }], []);
    expect(lookup).toBeUndefined();
    const d = autoMergeDecision({ configEnabled: true, flag: true, changeType: 'dependency', changedFiles: ['package-lock.json'], candidate: { package: 'a', fromVersion: '1.0.0', toVersion: '1.0.1', bump: 'patch' }, intentApproved: lookup, verdict: 'PRESERVED', verdictReasons: [], selectedTests: 1, layersNotReproven: [], risk: 'low', breaking: false } as AutoMergeInput);
    expect(d.eligible).toBe(false);
    expect(d.failed.join()).toMatch(/intentApproved not supplied/);
  });
});
