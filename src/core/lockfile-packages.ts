/**
 * The set of package names in a lockfile. The auto-merge gate compares the set before and after a change: a name
 * that appears only after is a package nobody chose. Versions are ignored, so a bump of an existing package is
 * not a new package. Pure: reads nothing from disk.
 *
 * Spec: specs/capabilities/auto-merge-gate.md
 */
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

/**
 * `names` are the packages the lockfile installs, under the name each is published as (an alias reads as its target).
 * `sources` maps each name to where it comes from, version removed, so a bump keeps its source and a swap changes it;
 * an empty string stands for "no source recorded".
 */
export type LockfileResult = { ok: true; names: Set<string>; sources: Map<string, Set<string>> } | { ok: false; reason: string };

const found = (set: Iterable<string>, sources: Map<string, Set<string>> = new Map()): LockfileResult => ({ ok: true, names: new Set(set), sources });
const addSource = (m: Map<string, Set<string>>, name: string, source: string): void => void m.set(name, (m.get(name) ?? new Set<string>()).add(source));

/** A source with the version taken out: `.../ms/-/ms-2.1.3.tgz#sha` and `.../ms/-/ms-2.1.4.tgz` are both `.../ms`. */
export function sourceKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const noFragment = raw.replace(/#.*$/, '').trim();
  const at = noFragment.indexOf('/-/');
  return at >= 0 ? noFragment.slice(0, at) : noFragment;
}
const unreadable = (file: string, why: string): LockfileResult => ({ ok: false, reason: `${file}: ${why}` });

function npmLock(file: string, text: string): LockfileResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return unreadable(file, 'not valid JSON');
  }
  const o = json as { lockfileVersion?: unknown; packages?: unknown } | null;
  if (!o || typeof o !== 'object' || (o.lockfileVersion !== 2 && o.lockfileVersion !== 3) || !o.packages || typeof o.packages !== 'object') {
    return unreadable(file, 'only lockfileVersion 2 and 3 with a packages map are read');
  }
  const out = new Set<string>();
  const sources = new Map<string, Set<string>>();
  for (const [key, value] of Object.entries(o.packages as Record<string, { name?: unknown; resolved?: unknown } | null>)) {
    if (key === '') continue;
    const marker = key.lastIndexOf('node_modules/');
    const pathName = marker >= 0 ? key.slice(marker + 'node_modules/'.length) : key;
    // An aliased package sits under the alias's path and names its real package in `name`: the real one is what installs.
    const name = typeof value?.name === 'string' && value.name !== '' ? value.name : pathName;
    out.add(name);
    addSource(sources, name, sourceKey(value?.resolved));
  }
  return found(out, sources);
}

/**
 * `/lodash@4.17.21`, `@scope/pkg@1.0.0(react@18.0.0)` (v6+), `ms@npm:evil-ms@9.0.0` (an alias) or
 * `/@scope/pkg/1.0.0_react@18.0.0` (v5, with a peer suffix) -> the package name.
 */
function pnpmName(key: string): string | undefined {
  const v5 = /^\/((?:@[^/@]+\/)?[^/@]+)\/v?\d/.exec(key);
  if (v5) return v5[1];
  let bare = key.replace(/^\//, '').replace(/\(.*$/, '');
  const alias = bare.indexOf('@npm:');
  if (alias > 0) bare = bare.slice(alias + '@npm:'.length);
  const at = bare.indexOf('@', 1);
  if (at > 0) return bare.slice(0, at);
  const slash = bare.lastIndexOf('/');
  return slash > 0 ? bare.slice(0, slash) : undefined;
}

function pnpmLock(file: string, text: string): LockfileResult {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return unreadable(file, 'not valid YAML');
  }
  const o = doc as { lockfileVersion?: unknown; packages?: unknown; snapshots?: unknown } | null;
  if (!o || typeof o !== 'object' || o.lockfileVersion === undefined) return unreadable(file, 'no lockfileVersion');
  const out = new Set<string>();
  const sources = new Map<string, Set<string>>();
  for (const section of [o.packages, o.snapshots]) {
    if (section === undefined || section === null) continue;
    if (typeof section !== 'object') return unreadable(file, 'packages is not a map');
    for (const [key, value] of Object.entries(section as Record<string, { resolution?: { tarball?: unknown; repo?: unknown; directory?: unknown } } | null>)) {
      const name = pnpmName(key);
      if (!name) return unreadable(file, `cannot read the package in ${key}`);
      out.add(name);
      const r = value?.resolution;
      if (r) addSource(sources, name, sourceKey(r.tarball ?? r.repo ?? r.directory));
    }
  }
  return found(out, sources);
}

/** The package a yarn lock key such as `ms@^2`, `ms@npm:^2` or `ms@npm:evil-ms@^9` installs; an alias reads as its target. */
function yarnTarget(spec: string): string | undefined {
  const at = spec.indexOf('@', 1);
  if (at <= 0) return undefined;
  const range = spec.slice(at + 1);
  if (!range.startsWith('npm:')) return spec.slice(0, at);
  const target = range.slice('npm:'.length);
  if (/^(?:[\^~<>=*|]|v?\d|[xX](?:$|\.))/.test(target) || target === '') return spec.slice(0, at); // a version range: the key's own name
  const t = target.indexOf('@', 1);
  return t > 0 ? target.slice(0, t) : target;
}

function yarnLock(file: string, text: string): LockfileResult {
  const out = new Set<string>();
  const sources = new Map<string, Set<string>>();
  let current: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    if (/^\s/.test(line)) {
      const src = /^\s+(?:resolved\s+"([^"]*)"|resolution:\s*"?([^"]*)"?)\s*$/.exec(line);
      if (src) {
        // berry `ms@npm:2.1.3`: drop the version, keep `ms@npm`
        const berry = src[2]?.replace(/^(.+?@npm):[^@]*$/, '$1');
        for (const n of current) addSource(sources, n, sourceKey(src[1] ?? berry));
      }
      continue;
    }
    if (line === '__metadata:') {
      current = [];
      continue;
    }
    if (!line.endsWith(':')) return unreadable(file, `unexpected line: ${line.slice(0, 40)}`);
    current = [];
    for (const raw of line.slice(0, -1).split(',')) {
      const spec = raw.trim().replace(/^"|"$/g, '');
      const name = yarnTarget(spec);
      if (!name) return unreadable(file, `cannot read the package in ${line.slice(0, 40)}`);
      out.add(name);
      current.push(name);
    }
  }
  return found(out, sources);
}

const pythonName = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, '-');

/**
 * `[[package]]` tables with a `name`: poetry.lock, uv.lock and Cargo.lock. The source is Cargo's and uv's `source =`
 * line, or poetry's `[package.source]` table (`type` and `url`); no source is the empty string.
 */
function tomlLock(file: string, text: string, normalize: (n: string) => string): LockfileResult {
  const out = new Set<string>();
  const sources = new Map<string, Set<string>>();
  let open = false;
  let named = false;
  let name: string | undefined;
  let source: string | undefined;
  let sub: '' | 'source' | 'other' = '';
  let poetry: { type?: string; url?: string } = {};
  const commit = (): void => {
    if (name !== undefined) addSource(sources, name, sourceKey(source ?? (poetry.url !== undefined || poetry.type !== undefined ? `${poetry.type ?? ''}|${poetry.url ?? ''}` : '')));
    name = undefined;
    source = undefined;
    poetry = {};
    sub = '';
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#') || /^\s/.test(line) || /^[\]})]/.test(line)) continue;
    if (line.trim() === '[[package]]') {
      if (open && !named) return unreadable(file, 'a [[package]] table has no name');
      commit();
      open = true;
      named = false;
      continue;
    }
    if (line.startsWith('[')) {
      if (open && !named) return unreadable(file, 'a [[package]] table has no name');
      open = false;
      const h = line.trim();
      if (h === '[package.source]') sub = 'source';
      else if (/^\[\[?package\./.test(h)) sub = 'other';
      else commit();
      continue;
    }
    if (!/^[\w."'-]+\s*=/.test(line)) return unreadable(file, `not TOML: ${line.slice(0, 40)}`);
    if (sub === 'source') {
      const kv = /^(type|url)\s*=\s*"([^"]*)"/.exec(line);
      if (kv) poetry[kv[1] as 'type' | 'url'] = kv[2];
      continue;
    }
    const m = open && !named ? /^name\s*=\s*"([^"]+)"/.exec(line) : null;
    if (m) {
      name = normalize(m[1]!);
      out.add(name);
      named = true;
      continue;
    }
    const src = open && named ? /^source\s*=\s*(.+?)\s*$/.exec(line) : null;
    if (src) source = src[1]!.replace(/^"|"$/g, '');
  }
  if (open && !named) return unreadable(file, 'a [[package]] table has no name');
  commit();
  return found(out, sources);
}

function goSum(file: string, text: string): LockfileResult {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== 3 || !f[2]!.startsWith('h1:')) return unreadable(file, `unexpected line: ${line.slice(0, 40)}`);
    out.add(f[0]!);
  }
  return found(out);
}

/** Package names in the lockfile `file` (any directory) with content `text`; unreadable for any other file or malformed text. */
export function lockfilePackages(file: string, text: string): LockfileResult {
  switch (path.posix.basename(file.replace(/\\/g, '/'))) {
    case 'package-lock.json':
    case 'npm-shrinkwrap.json':
      return npmLock(file, text);
    case 'pnpm-lock.yaml':
      return pnpmLock(file, text);
    case 'yarn.lock':
      return yarnLock(file, text);
    case 'poetry.lock':
    case 'uv.lock':
      return tomlLock(file, text, pythonName);
    case 'Cargo.lock':
      return tomlLock(file, text, (n) => n);
    case 'go.sum':
      return goSum(file, text);
    default:
      return unreadable(file, 'not a lockfile this gate can read');
  }
}
