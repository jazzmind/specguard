import { describe, expect, it } from 'vitest';

import { FINDING_CLASSES, categorize, mergeCategories, normalizeCwe, normalizeOwasp } from '../../src/core/finding-taxonomy.js';
import { PlanItemSchema, RemediationPlanSchema, remediationPlanJsonSchema } from '../../src/core/remediation-schema.js';
import { planToSarif } from '../../src/core/sarif.js';
import { fingerprintOf } from '../../src/pipelines/security-plan.js';
import { parseSemgrepResults } from '../../src/pipelines/security.js';
import type { RemediationPlan } from '../../src/core/remediation-schema.js';

const C = 'capabilities/security-and-remediation#finding-category';

describe('finding taxonomy', () => {
  // [claims: capabilities/security-and-remediation#finding-category]
  it('normalizes CWE and OWASP labels to ids', () => {
    expect(normalizeCwe('CWE-89: Improper Neutralization of Special Elements')).toEqual(['CWE-89']);
    expect(normalizeCwe(['CWE-79: XSS', 'cwe-79', '22', 'not a cwe'])).toEqual(['CWE-79', 'CWE-22']);
    expect(normalizeCwe(undefined)).toEqual([]);
    expect(normalizeOwasp('A03:2021 - Injection')).toEqual(['A03:2021']);
    expect(normalizeOwasp(['A01:2021 - Broken Access Control', 'A01:2021'])).toEqual(['A01:2021']);
    expect(normalizeOwasp(undefined)).toEqual([]);
    expect(C).toBeTruthy();
  });

  // [claims: capabilities/security-and-remediation#finding-category]
  it('maps CWEs to classes, falls back on rule keywords, then other', () => {
    const cls = (cwe?: string, ruleId?: string) => categorize({ detector: 'semgrep', cwe, ruleId }).class;
    expect(cls('CWE-89')).toBe('injection');
    expect(cls('CWE-78')).toBe('injection');
    expect(cls('CWE-79')).toBe('xss');
    expect(cls('CWE-22')).toBe('path-traversal');
    expect(cls('CWE-918')).toBe('ssrf');
    expect(cls('CWE-502')).toBe('deserialization');
    expect(cls('CWE-327')).toBe('crypto');
    expect(cls('CWE-306')).toBe('authn');
    expect(cls('CWE-862')).toBe('authz');
    expect(cls('CWE-798')).toBe('secrets');
    expect(cls('CWE-611')).toBe('misconfig');
    expect(cls(undefined, 'javascript.express.sql-injection')).toBe('injection');
    expect(cls(undefined, 'python.lang.md5-used')).toBe('crypto');
    expect(cls('CWE-99999', 'custom.rule')).toBe('other');
    expect(cls()).toBe('other');
    expect(categorize({ detector: 'semgrep', cwe: ['CWE-89: x'], owasp: 'A03:2021 - Injection' })).toEqual({ class: 'injection', cwe: ['CWE-89'], owasp: ['A03:2021'] });
    for (const c of [cls('CWE-89'), cls()]) expect(FINDING_CLASSES).toContain(c);
  });

  // [claims: capabilities/security-and-remediation#finding-category]
  it('classifies gitleaks as secrets with CWE-798 and advisories as vulnerable-dependency', () => {
    expect(categorize({ detector: 'gitleaks', ruleId: 'aws-key' })).toEqual({ class: 'secrets', cwe: ['CWE-798'] });
    expect(categorize({ detector: 'advisory', ruleId: 'npm-audit' })).toEqual({ class: 'vulnerable-dependency' });
  });

  // [claims: capabilities/security-and-remediation#finding-category]
  it('reads cwe and owasp from Semgrep metadata, as a string or a list', () => {
    const found = parseSemgrepResults({
      results: [
        { check_id: 'a', path: 'x.js', start: { line: 2 }, extra: { message: 'm', severity: 'ERROR', metadata: { cwe: ['CWE-89: SQL Injection'], owasp: ['A03:2021 - Injection', 'A01:2017 - Injection'] } } },
        { check_id: 'b', path: 'y.js', extra: { message: 'm', metadata: { cwe: 'CWE-79: XSS', owasp: 'A07:2017 - XSS' } } },
        { check_id: 'c', path: 'z.js', extra: { message: 'm' } },
      ],
    });
    expect(found[0]).toMatchObject({ ruleId: 'a', line: 2, cwe: ['CWE-89'], owasp: ['A03:2021', 'A01:2017'] });
    expect(found[1]).toMatchObject({ cwe: ['CWE-79'], owasp: ['A07:2017'] });
    expect(found[2].cwe).toBeUndefined();
    expect(found[2].owasp).toBeUndefined();
  });

  // [claims: capabilities/security-and-remediation#finding-category]
  it('gives a plan item its highest-ranked class across findings', () => {
    const cat = mergeCategories([{ class: 'xss', cwe: ['CWE-79'] }, { class: 'secrets', cwe: ['CWE-798'] }, { class: 'misconfig' }]);
    expect(cat).toEqual({ class: 'secrets', cwe: ['CWE-79', 'CWE-798'] });
    const order = ['secrets', 'injection', 'deserialization', 'ssrf', 'path-traversal', 'authz', 'authn', 'xss', 'crypto', 'vulnerable-dependency', 'misconfig', 'other'] as const;
    for (let i = 0; i < order.length - 1; i++) expect(mergeCategories([{ class: order[i + 1] }, { class: order[i] }])!.class).toBe(order[i]);
    expect(mergeCategories([undefined])).toBeUndefined();
  });

  // [claims: capabilities/security-and-remediation#finding-category]
  it('leaves the fingerprint to what was found, not its category', () => {
    // The scanner builds the fingerprint from detector, rule, path and message only.
    expect(fingerprintOf('semgrep', 'r', 'a.ts', 'm', 0)).toBe(fingerprintOf('semgrep', 'r', 'a.ts', 'm', 0));
    const src = categorize({ detector: 'semgrep', cwe: 'CWE-89', ruleId: 'r' });
    expect(JSON.stringify(fingerprintOf('semgrep', 'r', 'a.ts', 'm', 0))).not.toContain(src.class);
  });

  // [claims: capabilities/security-and-remediation#finding-category]
  it('still validates a plan written before categories existed, and publishes the field', () => {
    const old = {
      version: 1, id: 'scan-old', createdAt: '2026-10-22T00:00:00.000Z', tool: { name: 'specguard' },
      items: [{
        id: 'sec-1', title: 't', severity: 'high', type: 'code', change: 'code', summary: 's',
        findings: [{ id: 'f', detector: 'semgrep', message: 'm' }], claims: [], files: ['a.ts'],
        verify: { scope: 'listed', claims: [] }, status: 'open', statusHistory: [], fingerprint: 'abc',
      }],
    };
    expect(RemediationPlanSchema.safeParse(old).success).toBe(true);
    expect(PlanItemSchema.safeParse({ ...old.items[0], category: { class: 'bogus' } }).success).toBe(false);
    expect(PlanItemSchema.safeParse({ ...old.items[0], category: { class: 'xss', cwe: ['CWE-79'] } }).success).toBe(true);
    expect(JSON.stringify(remediationPlanJsonSchema())).toContain('"category"');
  });

  // [claims: capabilities/security-and-remediation#finding-category-sarif]
  it('tags SARIF rules with the class and external CWE tags', () => {
    const plan = {
      version: 1, id: 'p', createdAt: '2026-10-22T00:00:00.000Z', tool: { name: 'specguard' },
      items: [{
        id: 'i', title: 't', severity: 'high', type: 'code', change: 'code', summary: 's',
        findings: [{ id: 'f', detector: 'semgrep', ruleId: 'sqli', message: 'm', file: 'a.ts', line: 1 }], claims: [], files: ['a.ts'],
        verify: { scope: 'listed', claims: [] }, status: 'open', statusHistory: [], fingerprint: 'abc',
        category: { class: 'injection', cwe: ['CWE-89'], owasp: ['A03:2021'] },
      }],
    } as unknown as RemediationPlan;
    const run = planToSarif(plan).runs[0];
    const tags = (run.tool.driver.rules[0].properties as { tags: string[] }).tags;
    expect(tags).toEqual(expect.arrayContaining(['security', 'code', 'injection', 'external/cwe/cwe-89']));
    expect(run.results[0]).toMatchObject({ properties: { category: 'injection' } });
  });
});
