import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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

/** Stores a record the way an older server did: no `receivedAt`, the client's `createdAt` only. */
type Legacy = (snapshot: Snapshot, id: string) => Promise<void>;
async function legacyRow(pool: Db, s: Snapshot, id: string): Promise<void> {
  const text = JSON.stringify(s);
  await pool.query('INSERT INTO sg_snapshots (id, project, branch, commit_sha, created_at, origin, bytes, body) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [id, s.project, s.branch ?? null, s.commit ?? null, s.createdAt, s.origin, Buffer.byteLength(text), text]);
}
const legacyMakers:Array<[string, () => Promise<{ backend: Backend; legacy: Legacy }>]> = [
  [
    'file',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'sg-legacy-'));
      const legacy: Legacy = async (s, id) => {
        const d = path.join(dir, 'projects', s.project, 'snapshots');
        mkdirSync(d, { recursive: true });
        const text = JSON.stringify(s);
        writeFileSync(path.join(d, `${id}.json`), text);
        writeFileSync(path.join(d, `${id}.meta.json`), JSON.stringify({ id, project: s.project, branch: s.branch, commit: s.commit, createdAt: s.createdAt, origin: s.origin, bytes: Buffer.byteLength(text) }));
      };
      return { backend: fileBackend(dir), legacy };
    },
  ],
  [
    'postgres (pg-mem)',
    async () => {
      const { Pool } = newDb().adapters.createPg();
      const pool = new Pool() as unknown as Db;
      const backend = await pgBackend(pool);
      return { backend, legacy: (s, id) => legacyRow(pool, s, id) };
    },
  ],
  [
    'postgres (pg-mem, queries that yield to each other)',
    async () => {
      const { Pool } = newDb().adapters.createPg();
      const pool = new Pool() as unknown as Db;
      // A real database answers after a round trip, so concurrent puts interleave their select and insert.
      const slow: Db = {
        query: async (sql, params) => {
          await new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 4)));
          return pool.query(sql, params);
        },
        end: () => pool.end(),
      };
      return { backend: await pgBackend(slow), legacy: (s, id) => legacyRow(pool, s, id) };
    },
  ],
];

describe.each(legacyMakers)('server-side arrival order: %s [branch-backend-contract]', (_name, make) => {
  // [claims: capabilities/gate-publish-anywhere#concurrent-puts-stamped-in-order]
  it('stamps five concurrent puts to one project strictly increasing, and the last to resolve is the newest on its branch', async () => {
    const { backend: b } = await make();
    open.push(b);
    const order: string[] = [];
    const snaps = await Promise.all([1, 2, 3, 4, 5].map((n) => snapshot({ branch: 'feat/x', commit: `c${n}` })));
    const puts = await Promise.all(
      snaps.map(async (s) => {
        const record = await b.snapshots.put(s);
        order.push(record.commit!);
        return record;
      }),
    );
    expect(new Set(puts.map((r) => r.receivedAt)).size).toBe(5);
    const byResolution = order.map((c) => puts.find((r) => r.commit === c)!.receivedAt!);
    expect([...byResolution].sort()).toEqual(byResolution);
    expect((await b.snapshots.latestOnBranch('demo', 'feat/x'))!.record.commit).toBe(order.at(-1));
  });

  // [claims: capabilities/gate-publish-anywhere#unstamped-ranks-last]
  it('never lets a legacy record with a future client clock outrank a newer stamped record', async () => {
    const { backend: b, legacy } = await make();
    open.push(b);
    const future = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
    await legacy(await snapshot({ branch: 'main', commit: 'old', createdAt: future }), 'legacy-1');
    await b.snapshots.put(await snapshot({ branch: 'main', commit: 'new' }));
    expect((await b.snapshots.latestOnBranch('demo', 'main'))!.record.commit).toBe('new');
  });

  // [claims: capabilities/gate-publish-anywhere#unstamped-ranks-last]
  it('ranks legacy records among themselves by client clock when nothing is stamped', async () => {
    const { backend: b, legacy } = await make();
    open.push(b);
    await legacy(await snapshot({ branch: 'main', commit: 'a', createdAt: '2026-01-01T00:00:00.000Z' }), 'legacy-a');
    await legacy(await snapshot({ branch: 'main', commit: 'b', createdAt: '2026-02-01T00:00:00.000Z' }), 'legacy-b');
    expect((await b.snapshots.latestOnBranch('demo', 'main'))!.record.commit).toBe('b');
  });
});
