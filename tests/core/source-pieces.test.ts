import { describe, expect, it } from 'vitest';

import { oversizeReason, skipReason, splitIntoPieces } from '../../src/core/source-pieces.js';

const sigs = (file: string, text: string, cap: number): string[] => splitIntoPieces(file, text, cap).map((p) => p.signature);
const joined = (file: string, text: string, cap: number): string => splitIntoPieces(file, text, cap).map((p) => p.text).join('');

describe('source pieces [source-pieces]', () => {
  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  it('keeps a file within the cap as one piece, unchanged', () => {
    const text = 'export const a = 1;\nexport const b = 2;\n';
    const pieces = splitIntoPieces('src/a.ts', text, 12_000);
    expect(pieces).toHaveLength(1);
    expect(pieces[0]!.text).toBe(text);
    expect(pieces[0]!.startLine).toBe(1);
  });

  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  it('splits TypeScript at top-level declarations and route registrations, keeping doc comments and imports with their piece', () => {
    const text = [
      "import x from 'y';",
      '',
      '/** Alpha does the first thing. */',
      'export function alpha() {',
      '  return 1;',
      '}',
      '',
      'export class Beta {',
      '  m() {}',
      '}',
      '',
      "router.get('/orchard/pears', (req, res) => {",
      '  res.send(1);',
      '});',
      '',
      'export const GAMMA = 3;',
      '',
    ].join('\n');
    expect(sigs('src/a.ts', text, 120)).toEqual(['export function alpha()', 'export class Beta', "router.get('/orchard/pears', (req, res) =>", 'export const GAMMA = 3;']);
    const pieces = splitIntoPieces('src/a.ts', text, 120);
    expect(pieces[0]!.text.startsWith("import x from 'y';")).toBe(true);
    expect(pieces[0]!.text).toContain('/** Alpha does the first thing. */');
    expect(pieces[1]!.startLine).toBe(8);
    expect(joined('src/a.ts', text, 120)).toBe(text);
  });

  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  it('splits JavaScript, Python, Java, Kotlin and Go by their declarations', () => {
    const js = 'const a = () => {\n  return 1;\n};\n\nmodule.exports = { a };\n\nfunction b() {\n  return 2;\n}\n';
    expect(sigs('lib/x.js', js, 40)).toEqual(['const a = () =>', 'module.exports = { a };', 'function b()']);

    const py = ['import os', '', '@app.get("/pears")', 'def pears():', '    return 1', '', 'class Beta:', '    def m(self):', '        pass', '', 'LIMIT = 3', ''].join('\n');
    expect(sigs('app/x.py', py, 80)).toEqual(['@app.get("/pears") def pears():', 'class Beta:', 'LIMIT = 3']);

    const java = ['package demo;', '', 'public class Orchard {', '    private int count;', '', '    @Override', '    public int pears(int n) {', '        return n;', '    }', '', '    private void tidy() {', '    }', '}', ''].join('\n');
    expect(sigs('src/Orchard.java', java, 100)).toEqual(['public class Orchard', '@Override public int pears(int n)', 'private void tidy()']);

    const kt = ['class Basket(val n: Int) {', '    fun add(x: Int): Int {', '        return x', '    }', '}', '', 'fun top(): Int {', '    return 1', '}', ''].join('\n');
    expect(sigs('src/Basket.kt', kt, 70)).toEqual(['class Basket(val n: Int)', 'fun add(x: Int): Int', 'fun top(): Int']);

    const go = ['package main', '', 'import "fmt"', '', 'func Alpha() {', '\tfmt.Println(1)', '}', '', 'type Beta struct {', '\tX int', '}', '', 'func (b Beta) Gamma() int {', '\treturn b.X', '}', ''].join('\n');
    expect(sigs('cmd/x.go', go, 80)).toEqual(['func Alpha()', 'type Beta struct', 'func (b Beta) Gamma() int']);

    for (const [file, text, cap] of [['lib/x.js', js, 40], ['app/x.py', py, 80], ['src/Orchard.java', java, 100], ['src/Basket.kt', kt, 70], ['cmd/x.go', go, 80]] as const) {
      expect(joined(file, text, cap)).toBe(text);
    }
  });

  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  it('chunks other languages at line boundaries, losing nothing and staying within the cap', () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i} of a ruby file`).join('\n') + '\n';
    const pieces = splitIntoPieces('lib/x.rb', text, 120);
    expect(pieces.length).toBeGreaterThan(3);
    for (const p of pieces) {
      expect(p.text.length).toBeLessThanOrEqual(120);
      expect(p.text.endsWith('\n')).toBe(true);
    }
    expect(pieces.map((p) => p.text).join('')).toBe(text);
    expect(pieces[1]!.startLine).toBe(pieces[0]!.text.split('\n').length);
    expect(pieces[0]!.signature).toMatch(/^lines 1-\d+$/);
  });

  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  it('chunks a declaration longer than the cap and a language file with fewer than two declarations', () => {
    const body = Array.from({ length: 30 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    const text = `export function huge() {\n${body}\n}\n\nexport const tail = 1;\n`;
    const pieces = splitIntoPieces('src/a.ts', text, 150);
    expect(pieces.every((p) => p.text.length <= 150)).toBe(true);
    expect(pieces.map((p) => p.text).join('')).toBe(text);
    expect(pieces.filter((p) => p.signature.startsWith('export function huge()')).length).toBeGreaterThan(1);
    expect(pieces[pieces.length - 1]!.signature).toBe('export const tail = 1;');

    const flat = Array.from({ length: 30 }, (_, i) => `  call(${i});`).join('\n') + '\n';
    const flatPieces = splitIntoPieces('src/b.ts', flat, 100);
    expect(flatPieces.length).toBeGreaterThan(1);
    expect(flatPieces[0]!.signature).toMatch(/^lines 1-/);
  });

  // [claims: capabilities/spec-draft-at-scale#pieces-not-cuts]
  it('cuts a line longer than the cap only by character count, and the pieces still join to the file', () => {
    const long = 'x'.repeat(500);
    const text = `short\n${long}\nshort again\n`;
    const pieces = splitIntoPieces('data/x.txt', text, 100);
    for (const p of pieces) expect(p.text.length).toBeLessThanOrEqual(100);
    expect(pieces.map((p) => p.text).join('')).toBe(text);
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('cuts a line longer than the cap by character count, so no piece exceeds the cap and the pieces still join to the file [long-line]', () => {
    const text = `export const a = 1;\n${'x'.repeat(2_500)}\nexport const b = 2;\n`;
    const pieces = splitIntoPieces('src/min.ts', text, 1_000);
    expect(pieces.length).toBeGreaterThan(3);
    for (const p of pieces) expect(p.text.length).toBeLessThanOrEqual(1_000);
    expect(pieces.map((p) => p.text).join('')).toBe(text);
    // Line numbers follow the line breaks, not the fragments.
    expect(pieces[pieces.length - 1]!.startLine).toBeGreaterThanOrEqual(2);
    expect(pieces.at(-1)!.text.endsWith('export const b = 2;\n')).toBe(true);
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('cuts one huge line with no line break at all into pieces of the cap [one-line]', () => {
    const pieces = splitIntoPieces('dist/bundle.js', 'y'.repeat(25_000), 12_000);
    expect(pieces.map((p) => p.text.length)).toEqual([12_000, 12_000, 1_000]);
  });

  // [claims: capabilities/spec-draft-at-scale#file-send-limits]
  it('skips a file over the size ceiling and a file with a NUL byte in its first 8 KB [skip-reason]', () => {
    expect(skipReason('small\n')).toBeUndefined();
    expect(skipReason('x'.repeat(2_000), 1_000)).toContain('bytes is over the 1000 limit');
    // The limit counts bytes: 600 three-byte characters are 1,800 bytes.
    expect(skipReason('日'.repeat(600), 1_000)).toContain('1800 bytes');
    expect(oversizeReason(1_001, 1_000)).toContain('1001 bytes');
    expect(oversizeReason(1_000, 1_000)).toBeUndefined();
    expect(skipReason(`ab\0cd${'x'.repeat(100)}`)).toBe('looks binary');
    expect(skipReason(`${'x'.repeat(9_000)}\0`)).toBeUndefined();
  });
});
