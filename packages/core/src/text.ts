/**
 * Cleaning for untrusted text (scanner messages, rule names, tool versions) before it is stored
 * in a finding. Output renderers still escape for their own format (Markdown, HTML, terminal);
 * this only removes characters that have no business in plain text.
 */

/**
 * Code point ranges treated as unsafe in plain text, as numbers so that no invisible character
 * ever appears in this source file:
 * - C0 controls except tab (0x09) and newline (0x0A), DEL, and C1 controls. ESC (0x1B) starts
 *   terminal escape sequences, which could rewrite what a CLI user sees.
 * - The Unicode bidirectional controls behind "Trojan Source" (CVE-2021-42574), which make text
 *   display in a different order from how it reads to a parser or a reviewer.
 */
export const UNSAFE_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0x061c, 0x061c], // ARABIC LETTER MARK
  [0x200e, 0x200f], // LEFT-TO-RIGHT and RIGHT-TO-LEFT MARK
  [0x202a, 0x202e], // LRE, RLE, PDF, LRO, RLO
  [0x2066, 0x2069], // LRI, RLI, FSI, PDI
];

const escapeCodePoint = (codePoint: number): string =>
  `\\u{${codePoint.toString(16).padStart(4, '0')}}`;

const UNSAFE_CLASS = `[${UNSAFE_CODE_POINT_RANGES.map(([from, to]) =>
  from === to ? escapeCodePoint(from) : `${escapeCodePoint(from)}-${escapeCodePoint(to)}`,
).join('')}]`;

/** A fresh regex per call: a shared global regex carries `lastIndex` state between uses. */
const unsafeChars = (flags: string): RegExp => new RegExp(UNSAFE_CLASS, flags);

export function hasUnsafeChars(text: string): boolean {
  return unsafeChars('u').test(text);
}

export function stripUnsafeChars(text: string): string {
  return text.replace(unsafeChars('gu'), '');
}

/** Cut to at most `max` UTF-16 code units (what zod's `.max` counts), never inside a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** One line: unsafe characters removed, every whitespace run collapsed to a space, trimmed, capped. */
export function toSingleLine(text: string, max: number): string {
  const flat = stripUnsafeChars(text).replace(/\s+/gu, ' ').trim();
  return truncate(flat, max).trim();
}

/** Multi-line plain text: `\n` line endings, unsafe characters removed, trimmed, capped. */
export function toPlainText(text: string, max: number): string {
  const unixLines = text.replace(/\r\n?/gu, '\n');
  return truncate(stripUnsafeChars(unixLines).trim(), max);
}
