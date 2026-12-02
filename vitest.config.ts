import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const TIMING = ['tests/e2e/change-evidence.test.ts'];

export default defineConfig({
  resolve: {
    // Some tests import via bare `src/...` specifiers; vitest >=4 no longer resolves these root-relative.
    alias: [
      { find: /^specguard-core\//, replacement: fileURLToPath(new URL('./src/core/', import.meta.url)) },
      { find: /^src\//, replacement: fileURLToPath(new URL('./src/', import.meta.url)) },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    // tests/security/* are legacy LLM-generated stubs (truncated files, wrong import paths) that
    // never parsed; excluded until regenerated via `specguard security`.
    exclude: [...TIMING, 'node_modules/**', 'dist/**', 'tests/security/auth-state-machine.test.ts', 'tests/security/cli.test.ts', 'tests/security/config.test.ts', 'tests/security/doc-generate.test.ts', 'tests/security/docker.test.ts', 'tests/security/drift-registry.test.ts', 'tests/security/drift.test.ts', 'tests/security/extension.test.ts', 'tests/security/forward-generate.test.ts', 'tests/security/guardrails.test.ts', 'tests/security/heal.test.ts', 'tests/security/import.test.ts', 'tests/security/llm.test.ts', 'tests/security/matrix.test.ts', 'tests/security/mcp-server.test.ts', 'tests/security/npm-audit.test.ts', 'tests/security/playwright.test.ts', 'tests/security/reverse-generate.test.ts', 'tests/security/security.test.ts', 'tests/security/spec-parser.test.ts', 'tests/security/status.test.ts', 'tests/security/validate.test.ts', 'tests/security/writer.test.ts'],
    environment: 'node',
    // Many tests build temporary git repos and run the CLI; under a parallel full run on a busy machine 5s is too tight.
    // Many tests build real git repos and spawn processes (4-10 s alone); with the whole suite running in parallel on a busy machine they stretch past 30 s.
    testTimeout: 90_000,
    globals: false,
    passWithNoTests: true,
    // The hook latency budget is wall-clock time of a spawned process, so it is only meaningful when
    // nothing else is competing for the machine: that file runs alone, after every other file has finished.
    projects: [
      { extends: true, test: { name: 'main', sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: 'timing', include: TIMING, exclude: ['node_modules/**', 'dist/**'], sequence: { groupOrder: 2 }, fileParallelism: false } },
    ],
  },
});
