/**
 * Generates the benchmark repository for `spec draft`: 600 source files in 24 directories, every name invented,
 * each file declaring HTTP routes, and one long file (over the 12,000-character per-file cap) per directory.
 * It writes to a directory the caller owns (a temporary one) and returns the endpoints it declared.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const AREAS = ['orchard', 'lantern', 'quarry', 'harbor', 'meadow', 'ember'] as const;
export const FEATURES = ['pears', 'plums', 'cider', 'trellis'] as const;
export const FILES_PER_DIRECTORY = 25;

const METHODS = ['get', 'post', 'put', 'delete'] as const;

export interface FixtureEndpoint {
  method: string;
  path: string;
  /** Repo-relative file. */
  file: string;
}

export interface Fixture {
  /** Every generated source file, repo-relative, sorted. */
  files: string[];
  /** The files longer than the per-file cap. */
  longFiles: string[];
  /** The routes the generator wrote, which is the answer the benchmark is scored against. */
  endpoints: FixtureEndpoint[];
}

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

export function generateFixture(root: string): Fixture {
  const files: string[] = [];
  const longFiles: string[] = [];
  const endpoints: FixtureEndpoint[] = [];
  let serial = 0;

  for (const area of AREAS) {
    for (const feature of FEATURES) {
      for (let n = 0; n < FILES_PER_DIRECTORY; n += 1) {
        const long = n === 0;
        const rel = `src/${area}/${feature}/${feature.slice(0, 4)}${n}.ts`;
        const routes = long ? 5 : 1 + (serial % 2);
        const lines = [`// ${area} ${feature}, unit ${n}`, "import { Router } from './kit';", '', 'const router = Router();', ''];
        for (let k = 0; k < routes; k += 1) {
          const method = METHODS[(serial + k) % METHODS.length]!;
          const route = `/${area}/${feature}/unit${n}/part${k}`;
          endpoints.push({ method: method.toUpperCase(), path: route, file: rel });
          lines.push(`router.${method}('${route}', (req, res) => {`, `  res.send(handle${n}x${k}(req));`, '});', '');
          lines.push(`export function handle${n}x${k}(input: unknown): string {`);
          // The long files pad each handler so that the file ends up well past the cap.
          for (let pad = 0; pad < (long ? 70 : 2); pad += 1) lines.push(`  // step ${pad} of the ${feature} handling for ${area}`);
          lines.push('  return String(input);', '}', '');
        }
        write(root, rel, lines.join('\n'));
        files.push(rel);
        if (long) longFiles.push(rel);
        serial += 1;
      }
    }
  }
  return { files: files.sort(), longFiles, endpoints };
}
