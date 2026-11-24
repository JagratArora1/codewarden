import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  hasUnsafeChars,
  stripUnsafeChars,
  toPlainText,
  toSingleLine,
  truncate,
  UNSAFE_CODE_POINT_RANGES,
} from './text.js';

const char = (codePoint: number): string => String.fromCodePoint(codePoint);
const ESC = char(0x1b);
const RLO = char(0x202e);

describe('unsafe characters', () => {
  it('flags terminal escapes, NUL, DEL, C1 controls and bidi controls', () => {
    for (const codePoint of [0x00, 0x07, 0x0d, 0x1b, 0x7f, 0x85, 0x061c, 0x200f, 0x202e, 0x2069]) {
      expect(hasUnsafeChars(`a${char(codePoint)}b`)).toBe(true);
    }
  });

  it('allows tab, newline and ordinary Unicode', () => {
    expect(hasUnsafeChars('tab\there\nnew line, café, 日本語, emoji \u{1F512}')).toBe(false);
  });

  it('gives the same answer on repeated calls (no shared regex state)', () => {
    const results = [1, 2, 3].map(() => hasUnsafeChars(`x${ESC}`));
    expect(results).toEqual([true, true, true]);
  });

  it('strips them', () => {
    expect(stripUnsafeChars(`${ESC}[31mred${ESC}[0m ${RLO}txt`)).toBe('[31mred[0m txt');
  });
});

describe('truncate', () => {
  it('leaves short text alone and caps long text with an ellipsis', () => {
    expect(truncate('short', 10)).toBe('short');
    expect(truncate('abcdefghij', 5)).toBe('abcd…');
  });

  it('never leaves half a surrogate pair', () => {
    const cut = truncate(`ab\u{1F512}cd`, 4);
    expect(cut).toBe('ab…');
    expect(cut.length).toBeLessThanOrEqual(4);
  });
});

describe('toSingleLine and toPlainText', () => {
  it('flattens to one line', () => {
    expect(toSingleLine(`  a\n\tb ${ESC}c  `, 100)).toBe('a b c');
  });

  it('keeps line breaks in plain text but normalises CRLF', () => {
    expect(toPlainText('one\r\ntwo\rthree\n', 100)).toBe('one\ntwo\nthree');
  });
});

describe('repository hygiene', () => {
  // Trojan Source defence for codewarden itself: no invisible format character (Unicode
  // category Cf: bidi controls, zero-width spaces and joiners, byte order marks) may hide in our
  // own files. Fixture directories are skipped because hostile-input fixtures may need them.
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const skip = new Set([
    'node_modules',
    'dist',
    '.git',
    'fixtures',
    'coverage',
    '.vercel',
    '.codewarden',
  ]);
  const extensions = /\.(?:ts|js|json|md|ya?ml|toml)$|Dockerfile$/u;
  const invisible = /\p{Cf}/u;

  it('covers every bidi control that text cleaning strips', () => {
    const bidi = UNSAFE_CODE_POINT_RANGES.filter(([from]) => from >= 0x600);
    for (const [from, to] of bidi) {
      for (let codePoint = from; codePoint <= to; codePoint += 1) {
        expect(invisible.test(String.fromCodePoint(codePoint))).toBe(true);
      }
    }
  });

  function* sourceFiles(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) yield* sourceFiles(path);
      else if (extensions.test(entry.name)) yield path;
    }
  }

  it('has no invisible format characters in source or docs', () => {
    const offenders = [...sourceFiles(root)].filter((file) =>
      invisible.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('has no control characters other than tab and newline (LF only) in source or docs', () => {
    const allowed = new Set([0x09, 0x0a]);
    const offenders = [...sourceFiles(root)].filter((file) =>
      Array.from(readFileSync(file, 'utf8')).some((ch) => {
        const codePoint = ch.codePointAt(0) ?? 0;
        return (
          (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) && !allowed.has(codePoint)
        );
      }),
    );
    expect(offenders).toEqual([]);
  });
});
