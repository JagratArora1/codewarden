import { toPlainText, truncate } from './text.js';

/**
 * Sanitising model-written text before people see it in Markdown (PR comments, check runs;
 * PLAN task 2.7). The model's output is untrusted: a prompt injection in the scanned code could
 * make it write links, images (which load automatically and can carry data out in their URL),
 * HTML, @-mentions that ping people, or issue references.
 */

// Full-width look-alikes (built from code points so no unusual character sits in the source):
// they read the same but GitHub doesn't link or notify on them.
const FULLWIDTH_AT = String.fromCodePoint(0xff20);
const FULLWIDTH_HASH = String.fromCodePoint(0xff03);

const LINK_REMOVED = '[link removed]';
const IMAGE_REMOVED = '[image removed]';

/** Markdown and HTML that could link, embed, ping or format, made inert. */
export function sanitiseForMarkdown(text: string, maxLength: number): string {
  let out = toPlainText(text, Number.MAX_SAFE_INTEGER);
  // Images and links first, while their syntax is intact: images go, links keep their text.
  // A target may hold one level of parentheses, as in javascript:alert(1).
  out = out.replace(
    /!\[[^\]\n]{0,500}\]\((?:[^()\n]|\([^()\n]{0,200}\)){0,2000}\)/gu,
    IMAGE_REMOVED,
  );
  out = out.replace(/\[([^\]\n]{0,500})\]\((?:[^()\n]|\([^()\n]{0,200}\)){0,2000}\)/gu, '$1');
  // Autolinks, bare URLs and script-like schemes.
  out = out.replace(/<[a-z][a-z0-9+.-]{1,20}:[^>\s]{0,2000}>/giu, LINK_REMOVED);
  out = out.replace(/\b(?:https?|ftp|file|javascript|data|vbscript):\S{0,2000}/giu, LINK_REMOVED);
  out = out.replace(/\bwww\.\S{1,2000}/giu, LINK_REMOVED);
  // Mentions (@user, @org/team) and references (#123, GH-123 is harmless without the hash).
  out = out.replace(/@(?=[A-Za-z0-9])/gu, FULLWIDTH_AT);
  out = out.replace(/#(?=\d)/gu, FULLWIDTH_HASH);
  // HTML, then the Markdown characters that format, link or open code.
  out = out.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  out = out.replace(/[\\`*_[\]|~#!{}()]/gu, (ch) => `\\${ch}`);
  return truncate(out, maxLength);
}

/**
 * A fenced code block that its content can't close: the fence is one backtick longer than the
 * longest run of backticks inside (CommonMark), and the info string is reduced to letters.
 */
export function fencedCodeBlock(content: string, language = ''): string {
  const longestRun = Math.max(0, ...Array.from(content.matchAll(/`+/gu), (m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const info = language.replace(/[^a-z0-9-]/giu, '');
  const body = toPlainText(content, Number.MAX_SAFE_INTEGER);
  return `${fence}${info}\n${body}\n${fence}`;
}
