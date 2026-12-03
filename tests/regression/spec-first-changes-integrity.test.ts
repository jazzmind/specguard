import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../..');
const specPath = 'specs/capabilities/spec-first-changes.md';
const spec = readFileSync(join(root, specPath), 'utf8');

function frontmatterList(key: string): string[] {
  const m = spec.match(new RegExp(`^${key}:\\n((?:[ \\t]+-.*\\n|[ \\t]*#.*\\n)+)`, 'm'));
  if (!m) return [];
  return m[1]!
    .split('\n')
    .map((l) => l.match(/^\s+-\s+"?([^"#\s]+)"?/)?.[1])
    .filter((v): v is string => Boolean(v));
}

function claimIds(text: string): Set<string> {
  return new Set([...text.matchAll(/<!-- claim: ([\w-]+) -->/g)].map((m) => m[1]!));
}

describe('spec-first-changes capability stays whole under the request 58 amendment', () => {
  // [claims: capabilities/spec-first-changes#hook-latency-history-recorded]
  it('keeps the source ownership as globs, not a prose placeholder', () => {
    const sources = frontmatterList('sources');
    expect(sources).toContain('src/hooks/**');
    expect(sources).toContain('src/core/enforce.ts');
    expect(sources).toContain('src/core/proof-packet.ts');
    expect(sources).toContain('scripts/build-hook-bundle.mjs');
    expect(sources.some((s) => s.startsWith('('))).toBe(false);
  });

  // [claims: capabilities/spec-first-changes#hook-latency-history-recorded]
  it('keeps every claim a test in the repository tags, and no claim a test cites is missing', () => {
    const ids = claimIds(spec);
    expect(ids.size).toBeGreaterThanOrEqual(78);
    const tagged = execFileSync(
      'grep',
      ['-rhoE', 'capabilities/spec-first-changes#[a-z0-9-]+', join(root, 'tests')],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean)
      .map((t) => t.split('#')[1]!);
    const orphaned = [...new Set(tagged)].filter((id) => !ids.has(id));
    expect(orphaned).toEqual([]);
  });

  // [claims: capabilities/spec-first-changes#hook-latency-history-recorded]
  it('lists the guard tests it listed before and the new helper', () => {
    const tests = frontmatterList('tests');
    for (const t of ['tests/hooks/decide.test.ts', 'tests/core/proof-packet.test.ts', 'tests/hooks/stdin.test.ts', 'tests/helpers/timing.ts']) {
      expect(tests).toContain(t);
    }
    for (const t of tests) expect(existsSync(join(root, t)), t).toBe(true);
  });

  // [claims: capabilities/spec-first-changes#hook-latency-history-recorded]
  it('links only history entries that exist, including the decision for this change', () => {
    const files = new Set(readdirSync(join(root, 'specs/history')).map((f) => f.replace(/\.md$/, '')));
    const history = frontmatterList('history');
    expect(history.length).toBeGreaterThanOrEqual(12);
    expect(history.filter((h) => !files.has(h))).toEqual([]);
    expect(history.some((h) => h.includes('hook-latency'))).toBe(true);
  });

  // [claims: capabilities/spec-first-changes#hook-latency-history-recorded]
  it('keeps the system.md row title and claim count in step with the spec', () => {
    const system = readFileSync(join(root, 'specs/system.md'), 'utf8');
    const row = system.split('\n').find((l) => l.includes('capabilities/spec-first-changes.md'))!;
    expect(row).toContain('[Spec-First Changes]');
    expect(row).toMatch(new RegExp(`\\| ${claimIds(spec).size} \\|$`));
  });
});
