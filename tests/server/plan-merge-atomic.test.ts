import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../../src/core/config.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import type { PlanStore } from '../../src/core/state/plan-store.js';
import { buildSnapshot } from '../../src/pipelines/publish.js';
import type { Backend } from '../../src/server/central/backend.js';
import { centralRegistry } from '../../src/server/central/registry.js';
import { backendMakers, openPlan } from '../helpers/branch-fixture.js';
import { makeV2Repo } from '../helpers/v2-repo.js';

const open: Backend[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

let template: Snapshot | undefined;
async function snap(planId: string): Promise<Snapshot> {
  template ??= await buildSnapshot(await loadConfig(makeV2Repo().dir), { project: 'demo' });
  const base = JSON.parse(JSON.stringify(template)) as Snapshot;
  return { ...base, branch: 'main', commit: `c-${planId}`, plans: [openPlan(planId)] } as Snapshot;
}
const llm = { provider: 'openai', model: 'x' } as never;

describe.each(backendMakers)('plan merge on publish is atomic: %s [plan-merge-atomic]', (_n, make) => {
  const setup = async () => {
    const backend = await make();
    open.push(backend);
    return backend;
  };
  const registryOver = (backend: Backend, plans?: (real: PlanStore) => PlanStore) =>
    centralRegistry({ backend: plans ? { ...backend, plans: (p: string) => plans(backend.plans(p)) } : backend, llm, workDir: mkdtempSync(path.join(os.tmpdir(), 'sg-atomic-')) });

  // [claims: capabilities/gate-publish-anywhere#plan-merge-atomic]
  it('create refuses an id that exists and leaves it unchanged', async () => {
    const backend = await setup();
    const plans = backend.plans('demo');
    expect(await plans.create(openPlan('p1', 1))).toBe(true);
    expect(await plans.create(openPlan('p1', 3))).toBe(false);
    expect((await plans.read('p1'))!.items).toHaveLength(1);
  });

  // [claims: capabilities/gate-publish-anywhere#plan-merge-atomic]
  it('a status change that lands while a publish of the same plan merges is kept, not overwritten', async () => {
    const backend = await setup();
    const reg = registryOver(backend);
    await reg.publish(await snap('p1'));
    const incoming = await snap('p1');
    // Bypasses the registry's per-project lock, as a second server process would: a status change between the merge's read and write.
    let injected = false;
    const racing = registryOver(backend, (real) => ({
      ...real,
      update: async (id, fn) =>
        real.update(id, async (plan) => {
          const out = await fn(plan);
          if (!injected) {
            injected = true;
            // pg: lands first, so the merge's write conflicts and is redone on the fresh plan. file: serialised, so it runs after.
            void real.update(id, (p) => {
              p.items[0]!.statusHistory.push({ status: 'in-progress', at: '2026-10-16T00:00:00Z', by: 'tracker' } as never);
              p.items[0]!.status = 'in-progress' as never;
            });
          }
          return out;
        }),
    }));
    await racing.publish(incoming);
    await new Promise((r) => setTimeout(r, 20));
    const stored = (await backend.plans('demo').read('p1'))!;
    expect(stored.items[0]!.status).toBe('in-progress');
    expect(stored.items).toHaveLength(2);
  });

  // [claims: capabilities/gate-publish-anywhere#plan-merge-atomic]
  it('concurrent updates are all applied', async () => {
    const backend = await setup();
    const plans = backend.plans('demo');
    await plans.create(openPlan('p1', 1));
    await Promise.all(Array.from({ length: 6 }, (_, i) => plans.update('p1', (p) => { p.items[0]!.statusHistory.push({ status: 'open', at: `2026-10-16T00:00:0${i}Z`, by: 't' } as never); })));
    expect((await plans.read('p1'))!.items[0]!.statusHistory).toHaveLength(6);
  });

  // [claims: capabilities/gate-publish-anywhere#plan-merge-atomic]
  it('reports the plan as not merged when the store keeps failing, then merges on a retry', async () => {
    const backend = await setup();
    let failing = true;
    const flaky = registryOver(backend, (real) => ({
      ...real,
      update: async (id, fn) => { if (failing) throw new Error('conflict'); return real.update(id, fn); },
      create: async (plan) => { if (failing) throw new Error('conflict'); return real.create(plan); },
    }));
    const s = await snap('p1');
    await expect(flaky.publish(s)).rejects.toThrow(/plan p1 was not merged.*publish again/);
    expect(await backend.plans('demo').read('p1')).toBeNull();
    failing = false;
    await flaky.publish(s);
    expect((await backend.plans('demo').read('p1'))!.items).toHaveLength(2);
  });
});
