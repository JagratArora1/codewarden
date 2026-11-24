import { posix } from 'node:path';
import { isSafeRelativePath } from './finding.js';

/**
 * Scan-root-relative paths: every path a scanner reports (SARIF URIs, OSV-Scanner's absolute
 * lockfile paths) becomes a `/`-separated path inside the scan root, or is refused.
 */

export interface ScanRoot {
  /** `/`-separated, normalised, with a trailing `/`. */
  readonly prefix: string;
  /** Windows roots compare case-insensitively and treat `\` in paths as a separator. */
  readonly windows: boolean;
}

/** Parse an absolute root (`/src`, `C:\repo`); undefined when it isn't absolute. */
export function parseScanRoot(root: string): ScanRoot | undefined {
  const windows = /^[A-Za-z]:[\\/]/u.test(root);
  if (!windows && !root.startsWith('/')) return undefined;
  const normalised = posix.normalize(windows ? root.replaceAll('\\', '/') : root);
  return { prefix: normalised.endsWith('/') ? normalised : `${normalised}/`, windows };
}

export type Resolved<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };
export const ok = <T>(value: T): Resolved<T> => ({ ok: true, value });
export const fail = <T>(reason: string): Resolved<T> => ({ ok: false, reason });

export const hasScheme = (uri: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]+:/u.test(uri);

/** Percent-decode; a raw path that merely contains `%` is kept as written. */
function decodePath(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Turn a `file:` URI, an absolute path or a relative path into a path relative to the scan
 * root, or refuse it. Parsing is done here rather than with `fileURLToPath`, so the result is
 * the same on Windows and Linux.
 */
export function toScanRelativePath(uri: string, root: ScanRoot): Resolved<string> {
  let path: string;
  if (/^file:/iu.test(uri)) {
    let rest = uri.slice('file:'.length);
    if (rest.startsWith('//')) {
      const slash = rest.indexOf('/', 2);
      const host = slash === -1 ? rest.slice(2) : rest.slice(2, slash);
      if (host !== '' && host.toLowerCase() !== 'localhost') {
        return fail('file URI names a remote host');
      }
      rest = slash === -1 ? '/' : rest.slice(slash);
    }
    path = decodePath(rest);
    if (/^\/[A-Za-z]:/u.test(path)) path = path.slice(1);
  } else if (hasScheme(uri)) {
    return fail('URI scheme is not file');
  } else {
    path = decodePath(uri);
  }
  if (root.windows) path = path.replaceAll('\\', '/');

  let relative: string;
  if (path.startsWith('/') || /^[A-Za-z]:\//u.test(path)) {
    const normalised = posix.normalize(path);
    const head = normalised.slice(0, root.prefix.length);
    const inside = root.windows
      ? head.toLowerCase() === root.prefix.toLowerCase()
      : head === root.prefix;
    if (!inside) return fail('path is outside the scan root');
    relative = normalised.slice(root.prefix.length);
  } else {
    relative = posix.normalize(path);
  }
  if (relative === '..' || relative.startsWith('../')) return fail('path is outside the scan root');
  if (!isSafeRelativePath(relative)) return fail('path is not a file path inside the scan root');
  return ok(relative);
}
