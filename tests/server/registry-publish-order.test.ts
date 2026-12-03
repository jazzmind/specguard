import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../../src/core/config.js';
import type { Snapshot } from '../../src/core/snapshot.js';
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
async function snap(over: Partial<Snapshot>, planId?: string): Promise<Snapshot> {
  template ??= await buildSnapshot(await loadConfig(makeV2Repo().dir), { project: 'demo' });
  const base = JSON.parse(JSON.stringify(template)) as Snapshot;
  return { ...base, ...over, plans: planId ? [openPlan(planId)] : base.plans } as Snapshot;
}
const llm = { provider: 'openai', model: 'x' } as never;

describe.each(backendMakers)('registry publish ordering: %s [registry-publish-order]', (_n, make) => {
  const registry = async (keep?: number) => {
    const backend = await make();
    open.push(backend);
    return { backend, reg: centralRegistry({ backend, llm, keep, workDir: mkdtempSync(path.join(os.tmpdir(), 'sg-order-work-')) }) };
  };

  // [claims: capabilities/gate-publish-anywhere#publish-serialised-per-project]
  it('leaves the plan store on the newest arrival when main publishes race', async () => {
    const { backend, reg } = await registry();
    // Built in arrival order, then published at once: each plan is newer than the last, so a merge that ran out of turn shows as a wrong `previous`.
    const snaps: Snapshot[] = [];
    for (let i = 0; i < 8; i++) {
      const s = await snap({ branch: 'main', commit: `c${i}` }, `plan-${i}`);
      s.plans[0] = { ...s.plans[0]!, createdAt: `2026-10-15T00:00:0${i}Z` };
      snaps.push(s);
    }
    await Promise.all(snaps.map((s) => reg.publish(s)));
    const newest = (await backend.snapshots.latestOnBranch('demo', 'main'))!.snapshot.plans[0]!;
    expect(newest.id).toBe('plan-7');
    expect((await backend.plans('demo').read('latest'))!.id).toBe(newest.id);
    expect((await backend.snapshots.latest('demo'))!.snapshot.plans[0]!.id).toBe(newest.id);
    for (let i = 1; i < 8; i++) expect((await backend.plans('demo').read(`plan-${i}`))!.previous).toBe(`plan-${i - 1}`);
  });

  // [claims: capabilities/gate-publish-anywhere#arrival-order-latest-and-prune]
  it('shows and keeps the snapshot that arrived last even when its publisher clock runs behind', async () => {
    const { backend, reg } = await registry(2);
    await reg.publish(await snap({ branch: 'main', commit: 'c1', createdAt: '2026-10-15T12:00:00.000Z' }, 'p1'));
    await reg.publish(await snap({ branch: 'main', commit: 'c2', createdAt: '2026-10-15T11:00:00.000Z' }, 'p2'));
    await reg.publish(await snap({ branch: 'main', commit: 'c3', createdAt: '2026-10-15T10:00:00.000Z' }, 'p3'));
    expect((await backend.snapshots.latest('demo'))!.record.commit).toBe('c3');
    expect((await backend.snapshots.latestOnBranch('demo', 'main'))!.record.commit).toBe('c3');
    expect(await backend.snapshots.has('demo', 'c1', 'main')).toBe(false);
    expect(await backend.snapshots.has('demo', 'c2', 'main')).toBe(true);
    expect(await backend.snapshots.has('demo', 'c3', 'main')).toBe(true);
  });
});
