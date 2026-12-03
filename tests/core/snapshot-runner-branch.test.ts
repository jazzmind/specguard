import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { HOST_LABEL, GATE_RUNNER_KINDS } from '../../src/core/runner.js';
import { SnapshotSchema } from '../../src/core/snapshot.js';

const base = {
  version: 1,
  project: 'demo',
  createdAt: '2026-12-02T00:00:00Z',
  engineVersion: '1',
  hashVersion: 1,
  origin: 'local',
  specsRoot: 'specs',
  files: {},
  trace: { version: 1, generated: 'x', nodes: [], unowned: [], issues: [], totals: { claims: 0, sourceFiles: 0 } },
  ledger: {},
  plans: [],
};
const issuePaths = (over: Record<string, unknown>): string[] => {
  const r = SnapshotSchema.safeParse({ ...base, ...over });
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
};

describe('snapshot runner and branch rules', () => {
  // [claims: capabilities/gate-publish-anywhere#server-runner-strict]
  it('exports HOST_LABEL and holds runner to it as a strict object', () => {
    expect(HOST_LABEL.test('cmd-01.internal')).toBe(true);
    expect(HOST_LABEL.test('build box')).toBe(false);
    for (const kind of GATE_RUNNER_KINDS) expect(issuePaths({ runner: { kind, host: 'h1' } })).toEqual([]);
    expect(issuePaths({ runner: { kind: 'laptop' } })).toEqual([]);
    expect(issuePaths({})).toEqual([]);
    for (const runner of [{ kind: 'laptop', host: 'a b' }, { kind: 'laptop', host: '/x' }, { kind: 'laptop', host: '' }, { kind: 'nope' }, { kind: 'laptop', note: 'x' }]) {
      expect(issuePaths({ runner }).some((p) => p.startsWith('runner')), JSON.stringify(runner)).toBe(true);
    }
  });

  // [claims: capabilities/gate-publish-anywhere#server-branch-bounded]
  it('accepts git-legal branch names and refuses the rest, naming branch', () => {
    for (const ok of ['main', 'feat/x', 'release-1.2', '123/merge', 'feat/café', 'a'.repeat(255), 'a.b', 'x@y']) expect(issuePaths({ branch: ok }), ok).toEqual([]);
    const bad = ['', 'a'.repeat(256), 'a\tb', 'a\nb', 'a\x7fb', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a..b', 'a@{b', '/a', '.a', '-a', 'a/', 'a.', 'a.lock', 'a//b'];
    for (const b of bad) expect(issuePaths({ branch: b }), JSON.stringify(b)).toContain('branch');
  });
});

describe('docs/team-server.md', () => {
  // [claims: capabilities/gate-publish-anywhere#branch-routes-documented]
  it('describes the branch routes, runner inputs and the rules the server enforces', () => {
    const page = readFileSync(new URL('../../docs/team-server.md', import.meta.url), 'utf8');
    for (const needle of [
      '/api/v1/projects/:project/security/plans/latest?branch=',
      '/api/v1/projects/:project/security/sarif?branch=',
      '400',
      '404',
      'github-actions',
      'laptop',
      'cloud-agent',
      'command-node',
      'unknown',
      '--runner',
      'SPECGUARD_RUNNER',
      'SPECGUARD_RUNNER_HOST',
      HOST_LABEL.source,
      '255',
      '.lock',
      'received last',
    ]) expect(page, needle).toContain(needle);
  });
});
