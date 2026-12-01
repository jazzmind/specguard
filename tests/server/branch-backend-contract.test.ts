import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newDb } from 'pg-mem';
import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/core/config.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import { buildSnapshot } from '../../src/pipelines/publish.js';
import type { Backend } from '../../src/server/central/backend.js';
import { fileBackend } from '../../src/server/central/file-backend.js';
import { pgBackend, type Db } from '../../src/server/central/pg-backend.js';
import { makeV2Repo } from '../helpers/v2-repo.js';

const open: Backend[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

const makers: Array<[string, () => Promise<Backend>]> = [
  ['file', async () => fileBackend(mkdtempSync(path.join(os.tmpdir(), 'sg-branch-')))],
  [
    'postgres (pg-mem)',
    async () => {
      const { Pool } = newDb().adapters.createPg();
      return pgBackend(new Pool() as unknown as Db);
    },
  ],
];

let template: Snapshot | undefined;
async function snapshot(over: Partial<Snapshot> = {}): Promise<Snapshot> {
  template ??= await buildSnapshot(await loadConfig(makeV2Repo().dir), { project: 'demo' });
  return { ...JSON.parse(JSON.stringify(template)), ...over } as Snapshot;
}

describe.each(makers)('newest snapshot per branch: %s [branch-backend-contract]', (_name, make) => {
  const backend = async (): Promise<Backend> => {
    const b = await make();
    open.push(b);
    return b;
  };

  // [claims: capabilities/gate-publish-anywhere#newest-per-branch-storage]
  it('returns the snapshot the server received last for the branch, not the one with the latest client clock', async () => {
    const b = await backend();
    await b.snapshots.put(await snapshot({ branch: 'feat/x', commit: 'a1', createdAt: '2026-10-15T12:00:00.000Z' }));
    await b.snapshots.put(await snapshot({ branch: 'feat/x', commit: 'a2', createdAt: '2026-10-15T09:00:00.000Z' }));
    expect((await b.snapshots.latestOnBranch('demo', 'feat/x'))!.record.commit).toBe('a2');
  });

  // [claims: capabilities/gate-publish-anywhere#newest-per-branch-storage]
  it('is not changed by a publish to another branch, and answers nothing for an unknown branch or project', async () => {
    const b = await backend();
    await b.snapshots.put(await snapshot({ branch: 'feat/x', commit: 'a1' }));
    await b.snapshots.put(await snapshot({ branch: 'feat/y', commit: 'b1' }));
    expect((await b.snapshots.latestOnBranch('demo', 'feat/x'))!.record.commit).toBe('a1');
    expect((await b.snapshots.latestOnBranch('demo', 'feat/y'))!.snapshot.commit).toBe('b1');
    await b.snapshots.put(await snapshot({ branch: 'feat/x', commit: 'a3' }));
    expect((await b.snapshots.latestOnBranch('demo', 'feat/x'))!.record.commit).toBe('a3');
    expect((await b.snapshots.latestOnBranch('demo', 'feat/y'))!.record.commit).toBe('b1');
    expect(await b.snapshots.latestOnBranch('demo', 'feat/none')).toBeUndefined();
    expect(await b.snapshots.latestOnBranch('nope', 'feat/x')).toBeUndefined();
  });

  // [claims: capabilities/gate-publish-anywhere#branch-plan-route]
  it('records when the server received a snapshot and who published it', async () => {
    const b = await backend();
    const first = await b.snapshots.put(await snapshot({ branch: 'feat/x' }), { publishedBy: 'dev@acme.test' });
    const second = await b.snapshots.put(await snapshot({ branch: 'feat/x' }), { publishedBy: 'agent@acme.test' });
    expect(first.publishedBy).toBe('dev@acme.test');
    expect(Date.parse(first.receivedAt!)).not.toBeNaN();
    expect(second.receivedAt! > first.receivedAt!).toBe(true);
    expect((await b.snapshots.latestOnBranch('demo', 'feat/x'))!.record).toMatchObject({ publishedBy: 'agent@acme.test', receivedAt: second.receivedAt });
  });
});
