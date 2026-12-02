import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newDb } from 'pg-mem';

import type { RemediationPlan } from '../../src/core/remediation-schema.js';
import type { Backend } from '../../src/server/central/backend.js';
import { fileBackend } from '../../src/server/central/file-backend.js';
import { pgBackend, type Db } from '../../src/server/central/pg-backend.js';
import type { RateLimitConfig } from '../../src/server/central/rate-limit.js';
import { startCentralServer, type RunningCentralServer } from '../../src/server/central/server.js';

export const BOOTSTRAP = 'bootstrap-secret-for-tests';

export const backendMakers: Array<[string, () => Backend | Promise<Backend>]> = [
  ['file', () => fileBackend(mkdtempSync(path.join(os.tmpdir(), 'sg-branch-')))],
  [
    'postgres (pg-mem)',
    () => {
      const { Pool } = newDb().adapters.createPg();
      return pgBackend(new Pool() as unknown as Db);
    },
  ],
];

export interface BranchServer {
  server: RunningCentralServer;
  base: string;
  backend: Backend;
  /** A token made through the admin API. */
  mint(body: Record<string, unknown>): Promise<string>;
  stop(): Promise<void>;
}

/** A real team server on an ephemeral port over the given backend. */
export async function startOn(backend: Backend, extra: { rateLimit?: RateLimitConfig } = {}): Promise<BranchServer> {
  const server = await startCentralServer({
    backend,
    llm: { provider: 'litellm', model: 'fast', apiKeyEnv: 'NOKEY' },
    port: 0,
    host: '127.0.0.1',
    workDir: mkdtempSync(path.join(os.tmpdir(), 'sg-branch-work-')),
    auth: { bootstrapToken: BOOTSTRAP },
    ...extra,
  });
  return {
    server,
    base: server.url,
    backend,
    mint: async (body) => {
      const res = await fetch(`${server.url}/api/v1/admin/tokens`, { method: 'POST', headers: { Authorization: `Bearer ${BOOTSTRAP}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (res.status !== 201) throw new Error(`could not mint a token: ${res.status} ${await res.text()}`);
      return ((await res.json()) as { token: string }).token;
    },
    stop: async () => {
      await server.close();
      await backend.close();
    },
  };
}

/** A plan whose items are all open, so each one shows up in SARIF. `file` is where the findings sit. */
export function openPlan(id: string, n = 2, file = 'src/a.ts'): RemediationPlan {
  return {
    version: 1,
    id,
    createdAt: '2026-10-15T00:00:00Z',
    tool: { name: 'specguard' },
    items: Array.from({ length: n }, (_, i) => ({
      id: `${id}-${i}`,
      title: `finding ${i}`,
      severity: 'high' as const,
      type: 'code' as const,
      change: 'code' as const,
      summary: 'sql built from input',
      findings: [{ id: `f${i}`, detector: 'semgrep' as const, message: 'm', file, line: 10 + i }],
      claims: [],
      files: [file],
      verify: { scope: 'listed' as const, claims: [] },
      status: 'open' as const,
      statusHistory: [],
      fingerprint: `${id}-fp${i}`,
    })),
  } as unknown as RemediationPlan;
}
