import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/core/config.js';
import { readOutputLocations } from '../../src/core/output-locations.js';
import { parseCatalogYaml } from '../../src/plugins/feature-catalog/catalog.js';

const SECRET = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const APP = { name: 'app', repo: '.', specDir: 'specs', sources: { routes: ['src/**/*.ts'] }, framework: 'vitest', testOutput: 'tests/' };

async function configError(extra: Record<string, unknown>, app: Record<string, unknown> = {}): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sg-zodfmt-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, '.specguard'));
  writeFileSync(path.join(dir, '.specguard', 'config.json'), JSON.stringify({ apps: [{ ...APP, ...app }], ...extra }));
  try {
    await loadConfig(dir, { env: {} });
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected the config to be rejected');
}

describe('schema error text never echoes secrets or large values [zod-error-text]', () => {
  it('names the type, not the contents, of a rejected object or array', async () => {
    const msg = await configError({ remediate: { sandbox: { apiKey: SECRET } }, hooks: { onError: [SECRET] }, auth: { profiles: [{ name: 'a', strategy: { token: GH } }] } });
    expect(msg).not.toContain(SECRET);
    expect(msg).not.toContain(GH);
    expect(msg).toContain('remediate.sandbox');
    expect(msg).toMatch(/hooks\.onError: [^;]*received array/);
  });

  it('masks a secret string that fails an enum and clips a long one', async () => {
    const msg = await configError({ remediate: { sandbox: SECRET }, enforce: { default: 'x'.repeat(500) } });
    expect(msg).not.toContain(SECRET);
    expect(msg).toContain('[KEY]');
    expect(msg).not.toContain('x'.repeat(100));
  });

  it('bounds the message for a huge rejected object', async () => {
    const msg = await configError({ remediate: { sandbox: { blob: 'y'.repeat(5000) } } });
    expect(msg.length).toBeLessThan(600);
    expect(msg).not.toContain('y'.repeat(100));
  });

  it('masks a secret used as a record key', async () => {
    const msg = await configError({}, { test: { layers: { [SECRET]: ['a'] } } });
    expect(msg).not.toContain(SECRET);
    expect(msg).toContain('Invalid test layer');
    const rules = await configError({ testability: { rules: { [GH]: 'warn' } } });
    expect(rules).not.toContain(GH);
    expect(rules).toContain('not a testability rule id');
  });

  it('reports a bad test layer next to an error elsewhere in the same block', async () => {
    const msg = await configError({}, { test: { layers: { bogus: ['a'], unit: 'x' } } });
    expect(msg).toContain('Invalid test layer');
    expect(msg).toContain('layers.unit');
  });

  it('masks a secret in a rejected catalog version and a workspace value', () => {
    expect(() => parseCatalogYaml(`version: ${SECRET}\nfeatures: []\n`, 'f.yaml')).toThrow(/Invalid catalog: f\.yaml: version/);
    try {
      parseCatalogYaml(`version: ${SECRET}\nfeatures: []\n`, 'f.yaml');
    } catch (err) {
      expect((err as Error).message).not.toContain(SECRET);
    }
  });

  it('rejects an own __proto__ key where a keyed record would drop it', async () => {
    expect(await configError({}, { test: JSON.parse('{"layers":{"__proto__":["a"],"unit":["b"]}}') })).toContain('__proto__ is not allowed as a key');
    const dir = mkdtempSync(path.join(tmpdir(), 'sg-zodfmt-'));
    dirs.push(dir);
    mkdirSync(path.join(dir, '.specguard'));
    writeFileSync(path.join(dir, '.specguard', 'output-locations.json'), '{"version":1,"apps":{"a":{"__proto__":"x","specs":"s"}}}');
    expect(() => readOutputLocations(dir)).toThrow(/__proto__ is not allowed as a key/);
  });
});
