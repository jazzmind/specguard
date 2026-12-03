/**
 * One-line text for a zod validation failure, shared by the loaders that report schema errors
 * (config, workspace, contracts, catalog, the server API).
 *
 * Zod 4 words some failures more tersely than zod 3 did, so this restores the detail a reader needs:
 * a rejected enum or literal names the value received, and a rejected record key reports the key's own
 * message instead of "Invalid key in record".
 */
import type { z } from 'zod';

interface Flat {
  path: PropertyKey[];
  message: string;
  keyIssue: boolean;
}

function flatten(issue: z.core.$ZodIssue, base: PropertyKey[] = []): Flat[] {
  const path = [...base, ...issue.path];
  if (issue.code === 'invalid_key' || issue.code === 'invalid_element') {
    const inner = issue.issues.flatMap((i) => flatten(i as z.core.$ZodIssue));
    // The nested issues carry no location of their own: they belong to the key or element at `path`.
    if (inner.length > 0) return inner.map((i) => ({ path: [...path, ...i.path], message: i.message, keyIssue: issue.code === 'invalid_key' }));
  }
  return [{ path, message: issue.message, keyIssue: false }];
}

function valueAt(input: unknown, path: PropertyKey[]): { found: boolean; value?: unknown } {
  let current = input;
  for (const part of path) {
    if (current === null || typeof current !== 'object') return { found: false };
    current = (current as Record<PropertyKey, unknown>)[part];
  }
  return { found: current !== undefined, value: current };
}

const show = (value: unknown): string => (typeof value === 'string' ? `'${value}'` : JSON.stringify(value));

/**
 * `path: message; path: message`. Pass the parsed input to add `, received <value>` to enum and literal failures.
 * `root` names an empty path.
 */
export function formatZodIssues(err: z.ZodError, input?: unknown, root = '(root)'): string {
  return err.issues
    .flatMap((issue) => {
      const code = issue.code;
      return flatten(issue).map((flat) => {
        let message = flat.message;
        if (input !== undefined && code === 'invalid_value' && !flat.keyIssue) {
          const at = valueAt(input, flat.path);
          if (at.found) message += `, received ${show(at.value)}`;
        }
        const where = flat.path.length > 0 ? flat.path.map(String).join('.') : root;
        return `${where}: ${message}`;
      });
    })
    .join('; ');
}
