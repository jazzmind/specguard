/**
 * Reads the before and after text of a Maven or Gradle manifest and classifies every dependency version change
 * as patch, minor or major. Pure: it never reads the disk and never throws. When it cannot be sure it refuses and
 * says why, so the auto-merge gate treats the change as an unknown bump and leaves it to a person.
 *
 * Spec: specs/capabilities/jvm-manifest-bumps.md
 */
import path from 'node:path';

export type JvmBump = 'patch' | 'minor' | 'major';

export interface JvmChange {
  package: string;
  from: string;
  to: string;
  bump: JvmBump;
}

export interface JvmRefusal {
  package?: string;
  reason: string;
}

export interface JvmResult {
  changes: JvmChange[];
  refusals: JvmRefusal[];
}

/** The base names of the files this parser reads. */
export const JVM_MANIFESTS: ReadonlySet<string> = new Set(['pom.xml', 'build.gradle', 'build.gradle.kts', 'gradle.lockfile']);

const baseName = (file: string): string => path.posix.basename(file.replace(/\\/g, '/'));

export const isJvmManifestFile = (file: string): boolean => JVM_MANIFESTS.has(baseName(file));

// ---------------------------------------------------------------------------------------------------------------
// Versions

const VERSION = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/;

type Compared = { bump: JvmBump } | { refusal: string };

/** Ranges and dynamic versions: Maven `[1,2)` / `(,1.5]`, Gradle `1.+`, `+`, `latest.*`. */
const isRange = (v: string): boolean => /^[[(]/.test(v) || v.includes(',') || v.endsWith('+') || v.includes('!!') || v.startsWith('latest.');

function compareVersions(from: string, to: string): Compared {
  const a = VERSION.exec(from);
  const b = VERSION.exec(to);
  if (!a || !b || !/^([-._][\w.-]+)?$/.test(a[4] ?? '') || !/^([-._][\w.-]+)?$/.test(b[4] ?? '')) {
    return { refusal: `${quote(!a || !/^([-._][\w.-]+)?$/.test(a[4] ?? '') ? from : to)} is not a version the parser can compare` };
  }
  if (/snapshot/i.test(from) || /snapshot/i.test(to)) return { refusal: `a SNAPSHOT version is involved (${quote(from)} to ${quote(to)})` };
  if ((a[4] ?? '') !== (b[4] ?? '')) return { refusal: `the version qualifier changed (${quote(from)} to ${quote(to)})` };
  const n = (m: RegExpExecArray): number[] => [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  const [x, y] = [n(a), n(b)] as [number[], number[]];
  for (let k = 0; k < 3; k += 1) {
    if (x[k]! === y[k]!) continue;
    if (x[k]! > y[k]!) return { refusal: `a downgrade from ${quote(from)} to ${quote(to)}` };
    return { bump: (['major', 'minor', 'patch'] as const)[k]! };
  }
  return { refusal: `the version number did not change (${quote(from)} to ${quote(to)})` };
}

// ---------------------------------------------------------------------------------------------------------------
// Collecting a result

/** True when replacing one occurrence of `from` in the old line with `to` gives the new line. */
function explains(oldLine: string, newLine: string, from: string, to: string): boolean {
  for (let at = oldLine.indexOf(from); at !== -1; at = oldLine.indexOf(from, at + 1)) {
    if (oldLine.slice(0, at) + to + oldLine.slice(at + from.length) === newLine) return true;
  }
  return false;
}

/** Refusals are posted to the pull request, so manifest text quoted in one is cut to this many characters. */
const MAX_QUOTE = 120;

/** Whole refusal reasons are cut to this many characters, whatever text went into them. */
const MAX_REASON = 600;

/** At most `MAX_QUOTE` characters of manifest text, then `…` and how many were left out. */
export const quote = (text: string): string => (text.length <= MAX_QUOTE ? text : `${text.slice(0, MAX_QUOTE)}… (${text.length - MAX_QUOTE} more characters)`);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Which line of the manifest a parsed version change was read from. */
type Anchor =
  | { kind: 'pom-literal' }
  | { kind: 'pom-property'; names: string[] }
  | { kind: 'gradle-coord' }
  | { kind: 'gradle-var'; names: string[] }
  | { kind: 'lock' };

/** The one changed line a change accounts for, as a test over the old and new line. */
function lineTest(pkg: string, from: string, to: string, a: Anchor): (o: string, n: string) => boolean {
  switch (a.kind) {
    case 'pom-literal':
      // The line holds this dependency's <version> element; a line that also names an artifactId must name its own.
      return (o, n) => {
        const artifact = pkg.slice(pkg.indexOf(':') + 1);
        const others = [...o.matchAll(/<artifactId>\s*([^<]*?)\s*<\/artifactId>/g)].some((m) => m[1] !== artifact);
        return !others && new RegExp(`<version>\\s*${escapeRe(from)}\\s*</version>`).test(o) && explains(o, n, from, to);
      };
    case 'pom-property':
      return (o, n) => a.names.some((name) => new RegExp(`<${escapeRe(name)}>\\s*${escapeRe(from)}\\s*</${escapeRe(name)}>`).test(o)) && explains(o, n, from, to);
    case 'gradle-coord':
      return (o, n) => explains(o, n, `${pkg}:${from}`, `${pkg}:${to}`);
    case 'gradle-var':
      return (o, n) => a.names.some((name) => new RegExp(`\\b${escapeRe(name)}\\b['"\\]\\s]*=\\s*['"]`).test(o)) && explains(o, n, from, to);
    case 'lock':
      return (o, n) => {
        const [x, y] = [o.trim(), n.trim()];
        return x.startsWith(`${pkg}:${from}=`) && y === `${pkg}:${to}=${x.slice(pkg.length + from.length + 2)}`;
      };
  }
}

/** Input bounds: the regexes and the XML reader are only run on text this small. */
const MAX_TEXT = 1_000_000;
const MAX_GRADLE_LINE = 4_000;
/** A `${property}` version may expand to at most this many characters; real versions are a few. */
const MAX_EXPANDED = 1_000;

/** A changed Gradle line must be exactly a dependency declaration: configuration, a coordinate string or map entries, an optional `{`. */
const GRADLE_DECL = /^\s*[\w.]+\s*\(?\s*(?:(['"])[\w.-]+:[\w.-]+:[^'"\n]*\1|(?:\w+\s*[:=]\s*(['"])[^'"\n]*\2\s*,?\s*)+)\s*\)?\s*\{?\s*$/;
/** Or exactly a version assignment, such as `ext.v = '1'`, `val v = "1"`, `v = '1'` or `ext { v = '1' }`. */
const GRADLE_ASSIGN = /^\s*(?:ext\s*\{\s*)?(?:(?:ext\.|val |var |def )?\w+|extra\s*\[\s*(['"])\w+\1\s*\])\s*=\s*(['"])[^'"\n]*\2\s*\}?\s*$/;

class Collector {
  readonly changes: JvmChange[] = [];
  readonly refusals: JvmRefusal[] = [];
  private seen = new Set<string>();
  /** One expected changed line per recognised change; a property or variable shared by several dependencies counts once. */
  private edits = new Map<string, (o: string, n: string) => boolean>();

  refuse(rawReason: string, rawPkg?: string): void {
    // Whatever a caller built, a refusal stays small: it is posted to a pull request and copied into gate output.
    const reason = rawReason.length > MAX_REASON ? `${rawReason.slice(0, MAX_REASON)}… (${rawReason.length - MAX_REASON} more characters)` : rawReason;
    const pkg = rawPkg === undefined ? undefined : quote(rawPkg);
    const key = `${pkg ?? ''}|${reason}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.refusals.push(pkg ? { package: pkg, reason } : { reason });
  }

  /** A dependency on one side only is never a bump; a range on it is still named. */
  oneSided(kind: 'added' | 'removed', e: Entry): void {
    this.refuse(`dependency ${quote(e.pkg)} was ${kind}`, e.pkg);
    if (e.version !== undefined && isRange(e.version)) this.refuse(`it uses the version range or dynamic version ${quote(e.version)}`, e.pkg);
  }

  /** Classify one dependency whose resolved version went from `from` to `to`. */
  versions(pkg: string, from: string | undefined, to: string | undefined, anchor?: Anchor): void {
    if (from === undefined && to === undefined) return;
    if (from === undefined || to === undefined) return this.refuse(`its version was ${from === undefined ? 'added' : 'removed'}`, pkg);
    for (const v of [from, to]) if (isRange(v)) return this.refuse(`it uses the version range or dynamic version ${quote(v)}`, pkg);
    if (from === to) return;
    if (pkg.length > MAX_QUOTE) return this.refuse(`a package name longer than ${MAX_QUOTE} characters is not read`, pkg);
    const c = compareVersions(from, to);
    if ('refusal' in c) this.refuse(c.refusal, pkg);
    else {
      this.changes.push({ package: pkg, from, to, bump: c.bump });
      if (anchor) {
        const shared = anchor.kind === 'pom-property' || anchor.kind === 'gradle-var';
        const key = shared ? `${anchor.kind}|${anchor.names.join(',')}|${from}|${to}` : `${anchor.kind}|${this.edits.size}`;
        this.edits.set(key, lineTest(pkg, from, to, anchor));
      }
    }
  }

  /** Match entries by key across both sides: a one-sided entry is an added or removed dependency, never a bump. */
  diff(before: Map<string, Entry>, after: Map<string, Entry>, resolve: (e: Entry) => string | undefined, anchor?: Anchor): void {
    for (const [key, a] of after) {
      const b = before.get(key);
      if (!b) this.oneSided('added', a);
      else this.versions(a.pkg, resolve(b), resolve(a), anchor);
    }
    for (const [key, b] of before) if (!after.has(key)) this.oneSided('removed', b);
  }

  /**
   * Every changed line must be the line of a recognised change (the dependency's own version line, the property or
   * variable it reads, or its lockfile line), and every recognised change must have found its line. Anything else,
   * such as a repository URL that happens to hold the version text, is refused.
   */
  accountForEdits(file: string, before: string, after: string): void {
    const [x, y] = [before.split('\n'), after.split('\n')];
    if (x.length !== y.length) return this.refuse(`${file} gained or lost lines besides version changes, so the edit is not taken as safe`);
    const open = new Set(this.edits.keys());
    const gradle = /build\.gradle(\.kts)?$/.test(file);
    for (let i = 0; i < x.length; i += 1) {
      if (x[i] === y[i]) continue;
      // However the scanner reads a changed line, it must be nothing but a bare declaration: a trailing comment or any other syntax is refused.
      if (gradle && !(GRADLE_DECL.test(x[i]!) || GRADLE_ASSIGN.test(x[i]!)) || gradle && !(GRADLE_DECL.test(y[i]!) || GRADLE_ASSIGN.test(y[i]!))) {
        return this.refuse(`line ${i + 1} of ${file} changed but is not a bare dependency declaration or version assignment, so the edit is not taken as safe`);
      }
      if (file.endsWith('gradle.lockfile') && [x[i]!, y[i]!].every((l) => /^\s*(#|empty=)/.test(l))) continue; // the spec ignores these lines
      const key =[...open].find((k) => this.edits.get(k)!(x[i]!, y[i]!));
      if (key === undefined) return this.refuse(`line ${i + 1} of ${file} changed in a way that is not a recognised version bump, so the edit is not taken as safe`);
      open.delete(key);
    }
    if (open.size > 0) this.refuse(`a version change in ${file} was not found on a line of its own, so the edit is not taken as safe`);
  }

  finish(file: string, before: string, after: string): JvmResult {
    if (this.changes.length === 0 && this.refusals.length === 0 && before !== after) this.refuse(`no dependency version change was recognised in ${file}, so the edit is not taken as safe`);
    return { changes: this.changes, refusals: this.refusals };
  }
}

interface Entry {
  pkg: string;
  /** The version as written, before any `${property}` is replaced. */
  version?: string;
}

/** Keep the first entry per key; a second with the same key gets a numbered key. */
function addEntry(map: Map<string, Entry>, key: string, e: Entry): void {
  let k = key;
  for (let n = 2; map.has(k); n += 1) k = `${key}#${n}`;
  map.set(k, e);
}

// ---------------------------------------------------------------------------------------------------------------
// pom.xml

interface Pom {
  props: Map<string, string>;
  deps: Map<string, Entry>;
  boms: Map<string, Entry>;
}

interface XNode {
  name: string;
  kids: XNode[];
  text: string;
}

/** Whether `open` starts at `at`, ignoring case except for CDATA, without copying any text. */
function matchesOpener(src: string, at: number, open: string): boolean {
  if (open === '<![CDATA[') return src.startsWith(open, at);
  for (let i = 1; i < open.length; i++) {
    const want = open.charCodeAt(i);
    let c = src.charCodeAt(at + i);
    if (c >= 65 && c <= 90) c += 32; // ASCII letters only
    if (c !== (want >= 65 && want <= 90 ? want + 32 : want)) return false;
  }
  return true;
}

/**
 * Drops comments, processing instructions and DOCTYPE, and keeps CDATA text without its angle brackets. One forward
 * pass: a closer that is missing once is missing for every later opener, so no opener rescans the text.
 */
function stripMarkup(src: string): string {
  const kinds = [
    { open: '<!--', close: '-->', keep: false },
    { open: '<![CDATA[', close: ']]>', keep: true },
    { open: '<?', close: '?>', keep: false },
    { open: '<!DOCTYPE', close: '>', keep: false },
  ];
  const unclosed = new Set<string>();
  const parts: string[] = [];
  let at = 0; // text before this is already in parts
  let from = 0; // where the next opener is looked for
  for (let lt = src.indexOf('<'); lt !== -1; lt = src.indexOf('<', from)) {
    const kind = kinds.find((k) => !unclosed.has(k.open) && matchesOpener(src, lt, k.open));
    const end = kind ? src.indexOf(kind.close, lt + kind.open.length) : -1;
    if (!kind || end === -1) {
      if (kind) unclosed.add(kind.open);
      from = lt + 1;
      continue;
    }
    parts.push(src.slice(at, lt), kind.keep ? src.slice(lt + kind.open.length, end).replace(/[<>]/g, '') : '');
    at = from = end + kind.close.length;
  }
  parts.push(src.slice(at));
  return parts.join('');
}

/** A small XML reader that checks well-formedness: elements and their text; attributes are dropped. Undefined when malformed. */
function parseXml(src: string): XNode | undefined {
  const body = stripMarkup(src);
  const top: XNode = { name: '', kids: [], text: '' };
  const stack: XNode[] = [top];
  let at = 0;
  for (const m of body.matchAll(/<(\/?)([\w:.-]+)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^<>"'])*?)(\/?)>|([^<>]+)/g)) {
    if (m.index !== at) return undefined; // a stray < or >
    at = m.index + m[0].length;
    const cur = stack.at(-1)!;
    if (m[5] !== undefined) cur.text += m[5];
    else if (m[1]) {
      if (stack.length < 2 || cur.name !== m[2]) return undefined;
      stack.pop();
    } else {
      const node: XNode = { name: m[2]!, kids: [], text: '' };
      cur.kids.push(node);
      if (!m[4]) stack.push(node);
    }
  }
  return at === body.length && stack.length === 1 && top.kids.length === 1 ? top.kids[0] : undefined;
}

const kid = (n: XNode, name: string): XNode | undefined => n.kids.find((k) => k.name === name);
const kidText = (n: XNode, name: string): string | undefined => {
  const k = kid(n, name);
  return k && k.kids.length === 0 ? k.text.trim() : undefined;
};

function readPom(src: string): Pom | undefined {
  const root = parseXml(src);
  if (!root) return undefined;
  const pom: Pom = { props: new Map(), deps: new Map(), boms: new Map() };
  for (const p of kid(root, 'properties')?.kids ?? []) pom.props.set(p.name, p.text.trim());
  const walk = (node: XNode, trail: string[]): void => {
    for (const k of node.kids) {
      if (k.name === 'dependency' || k.name === 'plugin') {
        const g = kidText(k, 'groupId');
        const a = kidText(k, 'artifactId');
        if (g && a) {
          const entry: Entry = { pkg: `${g}:${a}`, version: kidText(k, 'version') };
          const section = trail.join('/');
          if (k.name === 'dependency' && kidText(k, 'scope') === 'import' && trail.at(-1) === 'dependencies' && trail.at(-2) === 'dependencyManagement') addEntry(pom.boms, `${section}#${entry.pkg}`, entry);
          else addEntry(pom.deps, `${section}#${k.name}#${entry.pkg}`, entry);
        }
      }
      walk(k, [...trail, k.name]);
    }
  };
  walk(root, [root.name]);
  return pom;
}

/** Replace each `${name}` using `lookup`; names with no value are reported through `missing`. */
function substitute(value: string, lookup: (name: string) => string | undefined, missing: (name: string) => void, touched: string[]): string {
  const tooBig = (): Error => new Error(`a version property expands past ${MAX_EXPANDED} characters, so the manifest is unreadable`);
  if (value.length > MAX_EXPANDED) throw tooBig();
  let out = value;
  for (let depth = 0; depth < 4 && out.includes('${'); depth += 1) {
    let next = '';
    let at = 0;
    for (const m of out.matchAll(/\$\{([^}]+)\}/g)) {
      next += out.slice(at, m.index);
      at = m.index + m[0].length;
      const v = lookup(m[1]!);
      if (v === undefined) {
        missing(m[1]!);
        next += m[0];
      } else {
        touched.push(m[1]!);
        if (next.length + v.length > MAX_EXPANDED) throw tooBig();
        next += v;
      }
      if (next.length > MAX_EXPANDED) throw tooBig();
    }
    out = next + out.slice(at);
  }
  return out;
}

function classifyPom(before: string, after: string, c: Collector, file: string): void {
  const a = readPom(before);
  const b = readPom(after);
  if (!a || !b) return c.refuse(`no dependency version change was recognised in ${file}: the ${!a ? 'old' : 'new'} text is not well-formed XML`);

  /** The version with its properties filled in: undefined when none is written, null when a property is not defined here. */
  const resolve = (pom: Pom, e: Entry, touched: string[] = []): string | null | undefined => {
    if (e.version === undefined) return undefined;
    let bad = false;
    const v = substitute(e.version, (name) => pom.props.get(name), (name) => {
      bad = true;
      c.refuse(`the version property \${${quote(name)}} is not defined in ${file} (it may come from a parent POM or the command line)`, e.pkg);
    }, touched);
    return bad ? null : v;
  };

  // A dependency that uses an undefined property cannot be read: refuse, even when nothing about it changed.
  for (const [pom, entries] of [[a, a.deps], [b, b.deps]] as const) for (const e of entries.values()) resolve(pom, e);

  for (const [key, ea] of b.deps) {
    const eb = a.deps.get(key);
    if (!eb) {
      c.oneSided('added', ea);
      continue;
    }
    const touched: string[] = [];
    const [from, to] = [resolve(a, eb, touched), resolve(b, ea, touched)];
    if (from !== null && to !== null) c.versions(ea.pkg, from, to, touched.length === 0 ? { kind: 'pom-literal' } : { kind: 'pom-property', names: [...new Set(touched)].sort() });
  }
  for (const [key, eb] of a.deps) if (!b.deps.has(key)) c.oneSided('removed', eb);

  for (const [key, ea] of b.boms) {
    const eb = a.boms.get(key);
    if (!eb) c.refuse(`BOM import ${quote(ea.pkg)} was added; the parser does not guess what versions a BOM changes`, ea.pkg);
    else if (resolve(a, eb) !== resolve(b, ea)) c.refuse(`BOM import ${quote(ea.pkg)} changed (${quote(eb.version ?? 'no version')} to ${quote(ea.version ?? 'no version')}); the parser does not guess what versions a BOM changes`, ea.pkg);
  }
  for (const [key, eb] of a.boms) if (!b.boms.has(key)) c.refuse(`BOM import ${quote(eb.pkg)} was removed; the parser does not guess what versions a BOM changes`, eb.pkg);
}

// ---------------------------------------------------------------------------------------------------------------
// build.gradle and build.gradle.kts

const DEP = /(['"])([\w.-]+):([\w.-]+):((?:[^'":@\s$]|\$\{[^}'"\n]*\}|\$(?!\{))+)((?:[:@][^'"\s]*)?)\1/g;
const DEP_WHOLE = new RegExp(`^(?:${DEP.source})$`);
const COORD = /(['"])([\w.-]+):([\w.-]+):([^'"\n]*)\1/g;
const PLATFORM = /\b(enforcedPlatform|platform)\s*\(\s*(['"])([^'"]*)\2\s*\)/g;
const CONSTRAINT = /\b(strictly|require|prefer)\s*(?:\(\s*)?(['"])([^'"\n]*)\2|\brejectAll\s*\(/g;
const ASSIGN = /\b(\w+)\s*=\s*(['"])([^'"\n]*)\2|\bextra\s*\[\s*(['"])(\w+)\4\s*\]\s*=\s*(['"])([^'"\n]*)\6/g;

/** A version variable is only trusted when it is defined once, at the top level of the file, and not delegated. */
const TOP_LEVEL_ASSIGN = /^(?:ext\s*\{\s*)?(?:(?:ext\.|val |var |def )?\w+|extra\s*\[\s*(['"])\w+\1\s*\])\s*=\s*(['"])[^'"\n]*\2\s*\}?\s*$/;
const DELEGATED = /^[ \t]*(?:val|var)\s+(\w+)(?:\s*:\s*[\w.<>?]+)?\s+by\b/gm;

interface Gradle {
  /** Per variable name: how many times it is defined, and whether any definition is not a plain top-level one. */
  varInfo: Map<string, { n: number; unsafe: boolean }>;
  /** A `/*` was found inside a block comment. */
  nestedComment: boolean;
  vars: Map<string, Set<string>>;
  deps: Map<string, Entry>;
  platforms: Map<string, string>;
  constraints: string[];
  /** Quoted `group:artifact:` strings whose version the DEP pattern cannot read. */
  unreadable: string[];
}

/**
 * Replaces every `//` line comment and block comment with spaces, keeping each newline so line numbers do not
 * move. One forward pass; a quote opens a string only until the end of its line, and `//` or `/*` inside a string is text.
 */
function blankComments(src: string, kotlin: boolean): { text: string; nested: boolean } {
  let out = '';
  let nested = false;
  let at = 0;
  let i = 0;
  const blank = (to: number): void => {
    out += src.slice(at, i) + src.slice(i, to).replace(/[^\n]/g, ' ');
    at = to;
    i = to;
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      if (src.startsWith(ch.repeat(3), i)) nested = true; // a triple-quoted string can span lines, so it is not read
      for (i += 1; i < src.length && src[i] !== ch && src[i] !== '\n'; i += 1) {
        if (src[i] === '\\' && (src[i + 1] === '\n' || src[i + 1] === '\r')) nested = true; // a string continued on the next line
        else if (src[i] === '\\') i += 1;
        else if (src[i] === '$' && src[i + 1] === '{') {
          // A `${...}` template may hold quotes of its own; one that does, or that spans lines, is ambiguous.
          const nl = src.indexOf('\n', i);
          const stop = nl === -1 ? src.length : nl;
          let end = i + 2;
          while (end < stop && src[end] !== '}') end += 1;
          if (end < stop && !/["'{]/.test(src.slice(i + 2, end))) i = end;
          else {
            // Quotes inside the template, or a template that runs past the end of its line: ambiguous, so refuse and skip the line.
            nested = true;
            i = stop;
            break;
          }
        }
      }
      if (src[i] === ch) i += 1;
    } else if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      blank(nl === -1 ? src.length : nl);
    } else if (ch === '/' && src[i + 1] === '*') {
      // Kotlin block comments nest and Groovy ones do not; a `/*` inside either is ambiguous, so it is flagged and refused.
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '*') {
          nested = true;
          if (kotlin) depth += 1;
          j += 2;
        } else if (src[j] === '*' && src[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else j += 1;
      }
      blank(depth > 0 ? src.length : j);
    } else {
      // A `/` outside every string and comment is a slashy string (`/"/`, `$/ .. /$`) or a division; either can hide a comment opener.
      if (ch === '/') nested = true;
      i += 1;
    }
  }
  return { text: out + src.slice(at), nested };
}

function readGradle(raw: string, kotlin: boolean): Gradle {
  const { text: src, nested } = blankComments(raw, kotlin);
  const g: Gradle = { varInfo: new Map(), nestedComment: nested, vars: new Map(), deps: new Map(), platforms: new Map(), constraints: [], unreadable: [] };
  for (const m of src.matchAll(ASSIGN)) {
    const name = m[1] ?? m[5];
    const value = m[3] ?? m[7];
    if (name === undefined || value === undefined) continue;
    (g.vars.get(name) ?? g.vars.set(name, new Set()).get(name)!).add(value);
    const from = src.lastIndexOf('\n', (m.index ?? 0) - 1) + 1;
    const nl = src.indexOf('\n', m.index ?? 0);
    const info = g.varInfo.get(name) ?? g.varInfo.set(name, { n: 0, unsafe: false }).get(name)!;
    info.n += 1;
    if (!TOP_LEVEL_ASSIGN.test(src.slice(from, nl === -1 ? src.length : nl))) info.unsafe = true;
  }
  for (const m of src.matchAll(DELEGATED)) {
    const info = g.varInfo.get(m[1]!) ?? g.varInfo.set(m[1]!, { n: 0, unsafe: false }).get(m[1]!)!;
    info.n += 1;
    info.unsafe = true;
  }
  // Blank every platform() call in one pass over the match offsets, so many calls stay linear.
  let rest = '';
  let at = 0;
  for (const m of src.matchAll(PLATFORM)) {
    g.platforms.set(`${m[1]}(${m[3]})`, `${m[1]}(${m[3]})`);
    rest += src.slice(at, m.index) + ' '.repeat(m[0].length);
    at = m.index + m[0].length;
  }
  rest += src.slice(at);
  for (const m of src.matchAll(CONSTRAINT)) g.constraints.push(m[1] ? `${m[1]}("${quote(m[3]!)}")` : 'rejectAll');
  for (const m of rest.matchAll(COORD)) if (!DEP_WHOLE.test(m[0])) g.unreadable.push(m[4]!);
  const count = new Map<string, number>();
  for (const m of rest.matchAll(DEP)) {
    const pkg = `${m[2]}:${m[3]}`;
    const n = (count.get(pkg) ?? 0) + 1;
    count.set(pkg, n);
    g.deps.set(`${pkg}#${n}`, { pkg, version: m[4] });
  }
  return g;
}

function classifyGradle(before: string, after: string, c: Collector, kotlin: boolean): void {
  const a = readGradle(before, kotlin);
  const b = readGradle(after, kotlin);
  if (a.nestedComment || b.nestedComment) return c.refuse('the file has a nested block comment, a triple-quoted string, a string template that holds a quote or spans lines, or a slash outside any string or comment, which Groovy and Kotlin read differently, so the parser does not guess what is commented out');

  const resolver = (g: Gradle, pkg: string, touched: string[] = []) => (value: string): string | undefined => {
    let bad = false;
    const out = value.replace(/\$\{([^}\n]+)\}|\$(\w+)/g, (whole, braced: string | undefined, bare: string | undefined) => {
      const name = (braced ?? bare)!;
      touched.push(name);
      const info = g.varInfo.get(name);
      if (info && (info.n > 1 || info.unsafe)) {
        c.refuse(`the version variable ${quote(name)} is defined more than once, delegated, or defined inside a block, so the parser cannot tell which definition a dependency reads`, pkg || undefined);
        bad = true;
        return whole;
      }
      const values = g.vars.get(name);
      if (!values) {
        c.refuse(`the version variable ${quote(name)} is not defined in this file (it may live in gradle.properties or a version catalog)`, pkg || undefined);
        bad = true;
        return whole;
      }
      if (values.size > 1) {
        c.refuse(`the version variable ${quote(name)} is defined more than once with different values`, pkg || undefined);
        bad = true;
        return whole;
      }
      return [...values][0]!;
    });
    return bad ? undefined : out;
  };

  // A dynamic version or a constraint block is refused whether or not it changed.
  for (const k of new Set([...a.constraints, ...b.constraints])) c.refuse(`it uses a ${k} version constraint, which the parser does not read`);

  for (const v of new Set([...a.unreadable, ...b.unreadable])) {
    c.refuse(isRange(v.trim()) || /[[(]/.test(v) ? `it uses the version range or dynamic version ${quote(v)}` : `a dependency version the parser cannot read: ${quote(v)}`);
  }

  const platformText = (g: Gradle, key: string): string => {
    const m = /^(\w+)\((.*)\)$/.exec(key)!;
    return `${m[1]}(${resolver(g, '')(m[2]!) ?? m[2]})`;
  };
  for (const key of new Set([...a.platforms.keys(), ...b.platforms.keys()])) {
    const [x, y] = [a.platforms.has(key) ? platformText(a, key) : undefined, b.platforms.has(key) ? platformText(b, key) : undefined];
    if (x === y) continue;
    c.refuse(`${key.split('(')[0]} import ${quote(key.slice(key.indexOf('(') + 1, -1))} changed; the parser does not guess what versions a platform changes`);
  }

  type Side = Entry & { resolved?: string; touched: string[] };
  const side = (g: Gradle): Map<string, Side> => {
    const out = new Map<string, Side>();
    for (const [key, e] of g.deps) {
      const touched: string[] = [];
      out.set(key, { ...e, resolved: resolver(g, e.pkg, touched)(e.version ?? ''), touched });
    }
    return out;
  };
  const [sa, sb] = [side(a), side(b)];
  for (const [key, ea] of sb) {
    const eb = sa.get(key);
    if (!eb) c.oneSided('added', ea);
    else if (eb.resolved !== undefined && ea.resolved !== undefined) {
      const names = [...new Set([...eb.touched, ...ea.touched])].sort();
      c.versions(ea.pkg, eb.resolved, ea.resolved, names.length === 0 ? { kind: 'gradle-coord' } : { kind: 'gradle-var', names });
    }
  }
  for (const [key, eb] of sa) if (!sb.has(key)) c.oneSided('removed', eb);
}

// ---------------------------------------------------------------------------------------------------------------
// gradle.lockfile

const LOCK_LINE = /^([^:\s#=]+):([^:\s=]+):([^=\s]+)=.*$/;

function readLock(src: string): { deps: Map<string, Entry>; other: Set<string> } {
  const deps = new Map<string, Entry>();
  const other = new Set<string>();
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('empty=')) continue;
    const m = LOCK_LINE.exec(line);
    if (m) addEntry(deps, `${m[1]}:${m[2]}`, { pkg: `${m[1]}:${m[2]}`, version: m[3] });
    else other.add(line);
  }
  return { deps, other };
}

function classifyLock(before: string, after: string, c: Collector): void {
  const a = readLock(before);
  const b = readLock(after);
  c.diff(a.deps, b.deps, (e) => e.version, { kind: 'lock' });
  for (const line of [...a.other, ...b.other]) if (a.other.has(line) !== b.other.has(line)) c.refuse(`a lockfile line the parser cannot read changed: ${quote(line)}`);
}

// ---------------------------------------------------------------------------------------------------------------

/** Every dependency version change in one JVM manifest, or the reasons the parser would not decide. */
export function classifyJvmManifest(file: string, before: string, after: string): JvmResult {
  const c = new Collector();
  try {
    const name = baseName(file);
    if (!JVM_MANIFESTS.has(name)) {
      c.refuse(`${file} is not a JVM manifest the parser reads (pom.xml, build.gradle, build.gradle.kts, gradle.lockfile)`);
      return { changes: c.changes, refusals: c.refusals };
    }
    if (before === after) return { changes: [], refusals: [] };
    if (before.length > MAX_TEXT || after.length > MAX_TEXT) {
      c.refuse(`${file} is larger than ${MAX_TEXT} characters, so the parser does not read it`);
      return { changes: c.changes, refusals: c.refusals };
    }
    if (name === 'pom.xml') classifyPom(before, after, c, file);
    else if (name === 'gradle.lockfile') classifyLock(before, after, c);
    else {
      if ([...before.split('\n'), ...after.split('\n')].some((l) => l.length > MAX_GRADLE_LINE)) {
        c.refuse(`${file} has a line longer than ${MAX_GRADLE_LINE} characters, so the parser does not read it`);
        return { changes: c.changes, refusals: c.refusals };
      }
      classifyGradle(before, after, c, name.endsWith('.kts'));
    }
    if (c.changes.length > 0 && c.refusals.length === 0) c.accountForEdits(file, before, after);
    return c.finish(file, before, after);
  } catch (err) {
    c.refuse(`no dependency version change was recognised in ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return { changes: [], refusals: c.refusals };
  }
}

const RANK = { patch: 1, minor: 2, major: 3 } as const;

/** The worst bump over several files. Any refusal, or nothing read at all, is `unknown`. */
export function worstJvmBump(results: JvmResult[]): { bump: JvmBump | 'unknown'; reasons: string[] } {
  const reasons = results.flatMap((r) => r.refusals.map((x) => (x.package ? `${x.package}: ${x.reason}` : x.reason)));
  if (reasons.length > 0) return { bump: 'unknown', reasons };
  let worst: JvmBump | undefined;
  for (const ch of results.flatMap((r) => r.changes)) if (!worst || RANK[ch.bump] > RANK[worst]) worst = ch.bump;
  return { bump: worst ?? 'unknown', reasons };
}
