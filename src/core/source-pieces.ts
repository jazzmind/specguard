/**
 * Splits a source file into pieces that each fit the per-file cap, so `spec draft` can summarise a long file whole.
 * TypeScript, JavaScript, Python, Java, Kotlin and Go are cut at top-level declarations (functions, classes, exported
 * constants, route registrations) found line by line, with no parser and no model; any other file, and any declaration
 * longer than the cap, is cut into fixed-size chunks that end on a line boundary. Joining the pieces gives back the file.
 *
 * Spec: specs/capabilities/spec-draft-at-scale.md
 */
import path from 'node:path';

/** Longest file, in characters, that is read as one piece. */
export const MAX_FILE_CHARS = 12_000;
/** Most pieces of one file that are summarised; the rest are left out and the summary says so. */
export const MAX_PIECES_PER_FILE = 40;
/** Largest file, in bytes, that is summarised at all; a larger one is skipped. */
export const MAX_FILE_BYTES = 1_000_000;
/** Hard ceilings on the configurable limits: a configured value above one is lowered to it. */
export const MAX_FILE_BYTES_CEILING = 5_000_000;
export const MAX_PIECES_CEILING = 200;

/** Why a file of `bytes` bytes is not sent to a model, checked from its size before it is read; `undefined` when it may be. */
export function oversizeReason(bytes: number, maxBytes = MAX_FILE_BYTES): string | undefined {
  return bytes > maxBytes ? `${bytes} bytes is over the ${maxBytes} limit` : undefined;
}

/** Why a file is not sent to a model, or `undefined` when it may be: too large in bytes, or binary (a NUL byte in the first 8 KB). */
export function skipReason(text: string, maxBytes = MAX_FILE_BYTES): string | undefined {
  const size = oversizeReason(Buffer.byteLength(text), maxBytes);
  if (size) return size;
  if (text.slice(0, 8192).includes('\0')) return 'looks binary';
  return undefined;
}

export interface SourcePiece {
  /** 0-based position in the file. */
  index: number;
  /** 1-based first line. */
  startLine: number;
  text: string;
  /** The declaration that opens the piece, such as `export function alpha(x: number): number`, or `lines 40-95` for a chunk. */
  signature: string;
}

type Language = 'js' | 'python' | 'jvm' | 'go';

const LANGUAGE_BY_EXTENSION: Record<string, Language> = {
  '.ts': 'js', '.tsx': 'js', '.mts': 'js', '.cts': 'js', '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.py': 'python',
  '.java': 'jvm', '.kt': 'jvm', '.kts': 'jvm',
  '.go': 'go',
};

const MODIFIERS = '(?:(?:public|private|protected|internal|static|final|abstract|open|override|sealed|data|enum|annotation|inline|suspend|operator|infix|tailrec|external|lateinit|const|synchronized|native|default|strictfp)\\s+)';

const JS_DECLARATION = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|abstract\s+class|interface|type|enum|const\s+enum|namespace|const|let|var)\b/;
const JS_OTHER = /^(?:export\b|(?:module\.)?exports\b|(?:app|router|server|fastify|\w*Router)\.(?:get|post|put|patch|delete|head|all|use)\s*\()/;
const PYTHON_DECLARATION = /^(?:async\s+def|def|class)\s|^[A-Z_][A-Z0-9_]*\s*(?::[^=]+)?=[^=]/;
const GO_DECLARATION = /^(?:func|type|var|const)\b/;
const JVM_TOP = new RegExp(`^${MODIFIERS}*(?:class|interface|enum|object|record|fun|typealias|val|var)\\b`);
const JVM_MEMBER = new RegExp(`^(?:${MODIFIERS}*(?:class|interface|enum|object|record|fun|typealias)\\b|${MODIFIERS}+[\\w<>\\[\\],.?\\s]*\\()`);

/** Lines that belong to the declaration under them: annotations, decorators and comments. */
const ATTACHED = /^(?:\s*(?:@\w|\/\/|\/\*)|\s*\*\/?(?:\s|$)|#)/;

const SIGNATURE_MAX = 160;

function isDeclaration(language: Language, line: string): boolean {
  switch (language) {
    case 'js':
      return JS_DECLARATION.test(line) || JS_OTHER.test(line);
    case 'python':
      return PYTHON_DECLARATION.test(line);
    case 'go':
      return GO_DECLARATION.test(line);
    case 'jvm': {
      // Members sit one level in, inside the class; deeper lines are bodies.
      const indent = line.length - line.trimStart().length;
      const tabs = line.startsWith('\t') ? 1 : 0;
      if (indent === 0) return JVM_TOP.test(line);
      if (tabs ? indent > 1 : indent > 4) return false;
      return JVM_MEMBER.test(line.trimStart());
    }
  }
}

function signatureOf(lines: string[], anchor: number, start: number): string {
  const decorators = lines.slice(start, anchor).map((l) => l.trim()).filter((l) => l.startsWith('@'));
  const head = lines[anchor]!.trim().replace(/\s*\{\s*$/, '');
  return [...decorators, head].join(' ').slice(0, SIGNATURE_MAX);
}

/** Cut each line longer than `cap` into fragments of `cap` characters, so no line, and so no piece, can exceed the cap. */
function splitLongLines(lines: string[], cap: number): string[] {
  if (lines.every((l) => l.length <= cap)) return lines;
  const out: string[] = [];
  for (const line of lines) {
    if (line.length <= cap) out.push(line);
    else for (let at = 0; at < line.length; at += cap) out.push(line.slice(at, at + cap));
  }
  return out;
}

/** Cut text into chunks of at most `cap` characters that end on a line boundary; a line longer than `cap` is cut by character count first. */
function chunk(lines: string[], cap: number): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const line of splitLongLines(lines, cap)) {
    if (current.length > 0 && size + line.length > cap) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export function splitIntoPieces(file: string, text: string, cap = MAX_FILE_CHARS): SourcePiece[] {
  if (text.length <= cap) return [{ index: 0, startLine: 1, text, signature: signatureOfWhole(text) }];
  // Keep every line break, so the pieces join back into the file exactly.
  const lines = text.split(/(?<=\n)/);
  const language = LANGUAGE_BY_EXTENSION[path.extname(file).toLowerCase()];

  const groups: Array<{ start: number; lines: string[]; signature?: string }> = [];
  const anchors: number[] = [];
  if (language) for (let i = 0; i < lines.length; i += 1) if (isDeclaration(language, lines[i]!)) anchors.push(i);

  if (anchors.length >= 2) {
    // Each declaration takes the comments and annotations right above it; the first piece also takes whatever precedes it.
    const anchorSet = new Set(anchors);
    const starts = anchors.map((anchor) => {
      let start = anchor;
      while (start > 0 && ATTACHED.test(lines[start - 1]!) && !anchorSet.has(start - 1)) start -= 1;
      return start;
    });
    anchors.forEach((anchor, k) => {
      const from = k === 0 ? 0 : starts[k]!;
      const to = k + 1 < anchors.length ? starts[k + 1]! : lines.length;
      groups.push({ start: from, lines: lines.slice(from, to), signature: signatureOf(lines, anchor, starts[k]!) });
    });
  } else {
    groups.push({ start: 0, lines });
  }

  const pieces: SourcePiece[] = [];
  for (const group of groups) {
    const size = group.lines.reduce((n, l) => n + l.length, 0);
    const parts = size <= cap ? [group.lines] : chunk(group.lines, cap);
    let line = group.start + 1;
    parts.forEach((part, k) => {
      const text = part.join('');
      // A cut long line makes fragments without a line break, so lines are counted by their breaks.
      const breaks = text.split('\n').length - 1;
      const last = line + Math.max(0, text.endsWith('\n') ? breaks - 1 : breaks);
      const signature = group.signature ? (k === 0 ? group.signature : `${group.signature} (part ${k + 1})`) : `lines ${line}-${last}`;
      pieces.push({ index: pieces.length, startLine: line, text, signature });
      line += breaks;
    });
  }
  return pieces;
}

function signatureOfWhole(text: string): string {
  const first = text.split('\n').find((l) => l.trim() !== '') ?? '';
  return first.trim().slice(0, SIGNATURE_MAX);
}
