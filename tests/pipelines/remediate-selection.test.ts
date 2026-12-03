/**
 * Test selection for code fixes (reverse importers) and stable test file paths.
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { testId } from '../../src/core/behavior-verdict.js';
import { parseJunitResults } from '../../src/core/test-results.js';
import type { TestRunReport } from '../../src/adapters/test-runners.js';
import { reverseImporters } from '../../src/pipelines/remediate/select-tests.js';
import { normalize, type TestJob } from '../../src/pipelines/remediate/steps.js';
import { runRemediate } from '../../src/pipelines/remediate/index.js';
import { makeFixture } from '../fixtures/remediate/make-project.js';

function repo(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sg-rev-')));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  return dir;
}

describe('reverse importers of a changed file [code-fix-test-selection]', () => {
  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('finds JS/TS importers: static, export-from, side-effect, require, dynamic, .js to .ts, index', async () => {
    const dir = repo({
      'lib/auth.ts': 'export const a = 1;\n',
      'lib/util/index.js': 'export const u = 1;\n',
      'test/static.test.js': "import { a } from '../lib/auth.js';\n",
      'test/dyn.test.js': "it('x', async () => { await import('../lib/auth.js'); });\n",
      'test/req.test.js': "const a = require('../lib/auth');\n",
      'test/side.test.js': "import '../lib/auth.ts';\n",
      'test/reexp.test.js': "export * from '../lib/auth';\n",
      'test/other.test.js': "import { u } from '../lib/util';\n",
      'test/bare.test.js': "import x from 'auth';\n",
    });
    const hits = await reverseImporters(dir, dir, 'lib/auth.ts');
    expect(hits).toEqual(['test/dyn.test.js', 'test/reexp.test.js', 'test/req.test.js', 'test/side.test.js', 'test/static.test.js']);
    expect(await reverseImporters(dir, dir, 'lib/util/index.js')).toEqual(['test/other.test.js']);
  });

  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('follows imports transitively up to depth 3', async () => {
    const dir = repo({
      'a.js': 'export const a = 1;\n',
      'b.js': "import { a } from './a.js';\n",
      'c.js': "import './b.js';\n",
      'd.js': "import './c.js';\n",
      'e.js': "import './d.js';\n",
    });
    expect(await reverseImporters(dir, dir, 'a.js')).toEqual(['b.js', 'c.js', 'd.js']);
    expect(await reverseImporters(dir, dir, 'a.js', { maxDepth: 2 })).toEqual(['b.js', 'c.js']);
  });

  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('finds Python importers (relative and absolute modules) and Go tests beside the file', async () => {
    const dir = repo({
      'pkg/__init__.py': '',
      'pkg/auth.py': 'x = 1\n',
      'pkg/rel.py': 'from .auth import x\n',
      'pkg/rel2.py': 'from . import auth\n',
      'tests/test_abs.py': 'from pkg.auth import x\n',
      'tests/test_imp.py': 'import pkg.auth\n',
      'tests/test_none.py': 'import pkg.other\n',
      'svc/h.go': 'package svc\n',
      'svc/h_test.go': 'package svc\n',
      'other/o_test.go': 'package other\n',
    });
    expect(await reverseImporters(dir, dir, 'pkg/auth.py', { maxDepth: 1 })).toEqual(['pkg/rel.py', 'pkg/rel2.py', 'tests/test_abs.py', 'tests/test_imp.py']);
    expect(await reverseImporters(dir, dir, 'svc/h.go')).toEqual(['svc/h_test.go']);
  });

  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('gives nothing for an unrelated file or an unsupported language', async () => {
    const dir = repo({ 'a.js': '', 'b.js': "import './a.js';\n", 'lonely.js': '', 'x.rb': 'require "y"\n' });
    expect(await reverseImporters(dir, dir, 'lonely.js')).toEqual([]);
    expect(await reverseImporters(dir, dir, 'x.rb')).toEqual([]);
    expect(await reverseImporters(dir, dir, 'missing.js')).toEqual([]);
  });

  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('remediate selects the importing test for a code fix and records why', async () => {
    const fx = makeFixture('safe');
    const config = await fx.config();
    config.remediate = { ...config.remediate, semgrep: true };
    const inner = fx.deps.run!;
    const run: NonNullable<typeof fx.deps.run> = async (cmd, args, o) => {
      if (cmd === 'npm' && args[0] === 'audit') return { stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), stderr: '', status: 0 };
      return inner(cmd, args, o);
    };
    const res = await runRemediate(config, { runId: 'sel-run', noLlm: true, dryRun: true }, {
      ...fx.deps,
      run,
      sast: async (dir: string) => ({ ok: true, findings: readFileSync(path.join(dir, 'src/app.mjs'), 'utf8').includes('// fixed') ? [] : [{ ruleId: 'js.rule', path: 'src/app.mjs', line: 2, message: 'm', severity: 'ERROR' }] }),
      codeFix: async (_i: unknown, content: string) => `${content}// fixed\n`,
    } as never);
    const item = res.report?.results?.[0];
    expect(item?.selectedTests.importing).toBeGreaterThanOrEqual(1);
    expect(item?.selectedTests.files).toContain('test/app.test.mjs');
  }, 180_000);
});

describe('test file paths are repo-relative and stable across worktrees [code-fix-test-selection]', () => {
  const xml = (file: string): string => `<testsuites><testsuite name="s"><testcase name="t" classname="test" file="${file}"/></testsuite></testsuites>`;
  const report = (tests: TestRunReport['tests']): TestRunReport => ({ tests, exitCode: 0, raw: '', parsed: true, timedOut: false, reportFiles: [], command: 'x' });

  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('makes an absolute JUnit file relative, with the same id under two worktree roots', () => {
    const a = repo({ 'test/app.test.js': '' });
    const b = repo({ 'test/app.test.js': '' });
    const ids = [a, b].map((root) => {
      const rows = parseJunitResults(xml(path.join(root, 'test/app.test.js')));
      const job = { cwd: root, key: 'k' } as unknown as TestJob;
      const [t] = normalize(report(rows), job, root);
      expect(t.file).toBe('test/app.test.js');
      return testId(t);
    });
    expect(ids[0]).toBe(ids[1]);
  });

  // [claims: capabilities/security-and-remediation#code-fix-test-selection]
  it('relativises against the worktree root for a job in a subdirectory, and leaves outside paths alone', () => {
    const root = repo({ 'svc/test/a.test.js': '' });
    const job = { cwd: path.join(root, 'svc'), key: 'k' } as unknown as TestJob;
    const rows = parseJunitResults(xml(path.join(root, 'svc/test/a.test.js')));
    expect(normalize(report(rows), job, root)[0].file).toBe('svc/test/a.test.js');
    const out = parseJunitResults(xml('/elsewhere/x.test.js'));
    expect(normalize(report(out), job, root)[0].file).toBe('/elsewhere/x.test.js');
  });
});
