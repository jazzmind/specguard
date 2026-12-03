import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  aggregateClaims,
  type TestCaseResult,
  detectResultFormat,
  parseResults,
  ResultParseError,
} from '../../src/core/test-results.js';

const fx = (name: string) => readFileSync(path.join(__dirname, '..', 'fixtures', 'results', name), 'utf8');

describe('test results', () => {
  // [claims: capabilities/conformance-testing#normalised-results]
  it('detects every format and rejects unknown content', () => {
    expect(detectResultFormat(fx('vitest.json'))).toBe('vitest');
    expect(detectResultFormat(fx('playwright.json'))).toBe('playwright');
    expect(detectResultFormat(fx('junit.xml'))).toBe('junit');
    expect(detectResultFormat(fx('pytest.json'))).toBe('pytest');
    expect(detectResultFormat(fx('go.jsonl'))).toBe('go');
    expect(detectResultFormat(fx('cargo.jsonl'))).toBe('cargo');
    expect(detectResultFormat('{"hello":1}')).toBeNull();
    expect(detectResultFormat('plain text')).toBeNull();
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('parses vitest results including pass, fail, skip', () => {
    const rows = parseResults(fx('vitest.json'));
    expect(rows.map((r) => r.status)).toEqual(['pass', 'fail', 'pass', 'skip']);
    expect(rows[0]).toMatchObject({ file: 'tests/awards.test.ts', durationMs: 4, claims: ['core/awards#award-once'] });
    expect(rows[1].message).toContain('AssertionError');
    expect(rows[1].claims).toEqual(['core/awards#no-dupes']);
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('parses playwright suites, tags, annotations', () => {
    const rows = parseResults(fx('playwright.json'));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ status: 'pass', claims: ['web/checkout#pay-card'], externalIds: ['PROJ-T12'], fullTitle: 'Checkout pays with card' });
    expect(rows[0].tags).toContain('@smoke');
    expect(rows[1]).toMatchObject({ status: 'fail', claims: ['web/checkout#bad-card'], message: 'expected visible' });
    expect(rows[2]).toMatchObject({ status: 'skip', claims: ['web/checkout#skipped-one'] });
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('parses junit xml with properties', () => {
    const rows = parseResults(fx('junit.xml'));
    expect(rows.map((r) => r.status)).toEqual(['pass', 'fail', 'skip']);
    expect(rows[0]).toMatchObject({ claims: ['core/awards#award-once'], externalIds: ['PROJ-T99'], file: 'tests/test_awards.py' });
    expect(rows[0].tags).toContain('@slow');
    expect(rows[1].claims).toEqual(['core/awards#no-dupes']);
    expect(rows[1].message).toBe('assert 2 == 1');
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('parses node:test junit output, whose top-level tests sit directly under <testsuites>', () => {
    const rows = parseResults(fx('node-test-junit.xml'));
    expect(rows.map((r) => `${r.title}:${r.status}`)).toEqual([
      'top level passes:pass', 'top level skipped:skip', 'nested passes:pass', 'nested fails:fail',
    ]);
    expect(detectResultFormat(fx('node-test-junit.xml'))).toBe('junit');
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('parses pytest-json-report', () => {
    const rows = parseResults(fx('pytest.json'));
    expect(rows.map((r) => r.status)).toEqual(['pass', 'fail', 'skip']);
    expect(rows[0].claims).toEqual(['core/awards#award-once']);
    expect(rows[1]).toMatchObject({ file: 'tests/test_awards.py', title: 'TestX::test_boom', claims: ['core/awards#no-dupes'] });
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('parses go and cargo json lines', () => {
    const go = parseResults(fx('go.jsonl'));
    expect(go.map((r) => [r.title, r.status])).toEqual([['TestAwardOnce', 'pass'], ['TestNoDupes', 'fail']]);
    const cargo = parseResults(fx('cargo.jsonl'));
    expect(cargo.map((r) => [r.title, r.status])).toEqual([['award_once', 'pass'], ['boom', 'fail']]);
  });

  // [claims: capabilities/conformance-testing#normalised-results]
  it('honours an explicit format and throws a typed error on bad input', () => {
    expect(() => parseResults('not json', 'vitest')).toThrow(ResultParseError);
    expect(() => parseResults('{"a":1}', 'auto')).toThrow(/unrecognised/);
    expect(() => parseResults('<html></html>', 'junit')).toThrow(ResultParseError);
  });

  it('aggregates claims', () => {
    const rows = [...parseResults(fx('vitest.json')), ...parseResults(fx('playwright.json'))];
    const agg = Object.fromEntries(aggregateClaims(rows).map((a) => [a.claim, a]));
    expect(agg['core/awards#award-once']).toMatchObject({ verdict: 'proven', exercised: 2, counterexamples: 0 });
    expect(agg['core/awards#no-dupes']).toMatchObject({ verdict: 'failed', exercised: 0, counterexamples: 1 });
    expect(agg['core/awards#no-dupes'].failures).toEqual(['awards no duplicates [claim: core/awards#no-dupes]']);
    expect(agg['core/awards#deferred']).toMatchObject({ verdict: 'unexercised', exercised: 0 });
    expect(agg['web/checkout#skipped-one'].verdict).toBe('unexercised');
  });
});

describe('row aggregation [row-aggregation]', () => {
  const result = (title: string, status: 'pass' | 'fail', claims: string[]): TestCaseResult => ({ file: 'f.test.ts', title, fullTitle: title, status, durationMs: 1, tags: [], claims, externalIds: [] });

  // [claims: capabilities/conformance-testing#row-aggregation]
  it('a row-tagged result counts for the row and for the parent claim, once even when it names both', () => {
    const agg = Object.fromEntries(
      aggregateClaims([
        result('row one', 'pass', ['cap#c/one']),
        result('claim only', 'pass', ['cap#c']),
        result('row two fails', 'fail', ['cap#c', 'cap#c/two']),
      ]).map((a) => [a.claim, a]),
    );
    expect(agg['cap#c/one']).toMatchObject({ verdict: 'proven', exercised: 1, counterexamples: 0 });
    expect(agg['cap#c/two']).toMatchObject({ verdict: 'failed', exercised: 0, counterexamples: 1 });
    expect(agg['cap#c']).toMatchObject({ verdict: 'failed', exercised: 2, counterexamples: 1 });
    expect(agg['cap#c'].tests).toHaveLength(3);
  });

  // [claims: capabilities/conformance-testing#row-aggregation]
  it('keeps the parent of a repo-prefixed row ref under the same prefix', () => {
    const agg = aggregateClaims([result('t', 'pass', ['web:cap#c/one'])]).map((a) => a.claim);
    expect(agg).toEqual(['web:cap#c', 'web:cap#c/one']);
  });
});
