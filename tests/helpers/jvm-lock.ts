import type { JvmFileText } from '../../src/core/jvm-manifest-bump.js';

const lockText = (script: string): string => {
  const code = script.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const lines = new Set<string>();
  for (const m of code.matchAll(/(['"])([\w.-]+:[\w.-]+):([^'"$\s:@]+)\1/g)) lines.add(`${m[2]}:${m[3]}=compileClasspath`);
  return [...lines].sort().join('\n') + '\nempty=\n';
};

/** The gradle.lockfile an honest build would commit beside a script change: one line per literal coordinate. */
export const lockFor = (before: string, after: string): JvmFileText[] => [{ file: 'gradle.lockfile', before: lockText(before), after: lockText(after) }];
