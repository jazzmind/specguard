import { writeFileSync } from 'node:fs';
import { newDb } from 'pg-mem';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../../src/core/config.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import type { PlanStore } from '../../src/core/state/plan-store.js';
import { buildSnapshot } from '../../src/pipelines/publish.js';
import type { Backend } from '../../src/server/central/backend.js';
import { fileBackend } from '../../src/server/central/file-backend.js';
import { pgBackend, type Db } from '../../src/server/central/pg-backend.js';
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

const corruptible: Array<[string, () => Promise<{ backend: Backend; corrupt(id: string): Promise<void> }>]> = [
  [
    'file',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'sg-corrupt-'));
      const backend = fileBackend(dir);
      return { backend, corrupt: async (id) => { const loc = await backend.plans('demo').write(openPlan(id, 1)); writeFileSync(loc, '{"not":"a plan"}'); } };
    },
  ],
  [
    'postgres (pg-mem)',
    async () => {
      const pool = new (newDb().adapters.createPg().Pool)() as unknown as Db;
      const backend = await pgBackend(pool);
      return { backend, corrupt: async (id) => { await backend.plans('demo').write(openPlan(id, 1)); await pool.query('UPDATE sg_plans SET body = $1 WHERE project = $2 AND id = $3', ['{"not":"a plan"}', 'demo', id]); } };
    },
  ],
];

describe.each(corruptible)('a stored plan that does not parse: %s [plan-merge-atomic]', (_n, make) => {
  // [claims: capabilities/gate-publish-anywhere#plan-merge-atomic]
  it('is replaced by the published plan, and prune still runs', async () => {
    const { backend, corrupt } = await make();
    open.push(backend);
    const reg = centralRegistry({ backend, llm, keep: 1, workDir: mkdtempSync(path.join(os.tmpdir(), 'sg-atomic-')) });
    await reg.publish(await snap('p0'));
    await corrupt('p1');
    await reg.publish(await snap('p1'));
    expect((await backend.plans('demo').read('p1'))!.items.filter((i) => i.id.startsWith('p1-'))).toHaveLength(2);
    expect(await backend.snapshots.has('demo', 'c-p0', 'main')).toBe(false);
    expect(await backend.snapshots.has('demo', 'c-p1', 'main')).toBe(true);
  });
});
