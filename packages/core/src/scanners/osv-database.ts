import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ScannerConfigError } from './types.js';
import { isAbsolutePath } from './util.js';

/**
 * The OSV offline database for the sandbox (task 6.1, DECISIONS D43). OSV-Scanner's `--offline`
 * mode reads `<dir>/osv-scalibr/<ecosystem>/all.zip`, where `<dir>` is
 * `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` (`/osv-db` in the image). The sandbox has no network,
 * so the database is downloaded outside it, on the worker host, and mounted read-only.
 *
 * Verified against OSV-Scanner 2.7.0's source (2026-11-24): the subdirectory is `osv-scalibr`
 * (its offline-mode documentation still says `osv-scanner`), and a lockfile whose ecosystem has
 * no database makes the scan exit 127, so every ecosystem a repository uses must be present.
 */

/** Subdirectory of the database directory that OSV-Scanner 2.7.0 reads. */
export const OSV_DB_SUBDIR = 'osv-scalibr';
/** OSV's public bucket of per-ecosystem archives (documented in OSV-Scanner's offline mode). */
export const OSV_DB_BASE_URL = 'https://osv-vulnerabilities.storage.googleapis.com';

/**
 * Ecosystems whose lockfiles and manifests OSV-Scanner reads in a source scan. Sizes on
 * 2026-11-24: npm 222 MB (it includes malicious-package advisories), PyPI 38 MB, Go 13 MB,
 * Packagist 11 MB, Maven 11 MB, RubyGems 5 MB, crates.io 4 MB, NuGet 3 MB; the rest are smaller.
 */
export const DEFAULT_OSV_ECOSYSTEMS: readonly string[] = [
  'npm',
  'PyPI',
  'Go',
  'crates.io',
  'Maven',
  'RubyGems',
  'Packagist',
  'NuGet',
  'Pub',
  'Hex',
  'CRAN',
  'SwiftURL',
  'Hackage',
];

/** Largest archive accepted, as a guard against a runaway download. */
export const OSV_DB_MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;

const ECOSYSTEM_NAME = /^[A-Za-z0-9][A-Za-z0-9.]*(?: [A-Za-z0-9.]+)*$/u;

export interface RefreshOsvDatabaseOptions {
  /** Absolute path of the database directory (what the runner mounts at `/osv-db`). */
  readonly dir: string;
  /** Default `DEFAULT_OSV_ECOSYSTEMS`. */
  readonly ecosystems?: readonly string[];
  /** Injected for tests. Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly maxArchiveBytes?: number;
}

export interface OsvArchiveRefresh {
  readonly ecosystem: string;
  /** `downloaded`, or `current` when the local archive already matched the bucket's MD5. */
  readonly status: 'downloaded' | 'current';
  readonly bytes: number;
}

/** A download that failed or did not match the bucket's checksum. Carries no response body. */
export class OsvDatabaseError extends Error {
  readonly ecosystem: string;

  constructor(ecosystem: string, problem: string) {
    super(`OSV database for ${ecosystem}: ${problem}`);
    this.name = 'OsvDatabaseError';
    this.ecosystem = ecosystem;
  }
}

/** Where OSV-Scanner looks for one ecosystem's archive. */
export function osvArchivePath(dir: string, ecosystem: string): string {
  return join(dir, OSV_DB_SUBDIR, ecosystem, 'all.zip');
}

/** The MD5 from a Google Cloud Storage `x-goog-hash` header (`crc32c=...,md5=<base64>`). */
export function md5FromGoogHash(header: string | null): string | undefined {
  if (header === null) return undefined;
  for (const part of header.split(',')) {
    const match = /^\s*md5=([A-Za-z0-9+/]{22}==)\s*$/u.exec(part);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

async function fileMd5(path: string): Promise<string | undefined> {
  try {
    const hash = createHash('md5');
    await pipeline(createReadStream(path), hash);
    return hash.digest('base64');
  } catch {
    return undefined;
  }
}

async function refreshArchive(
  ecosystem: string,
  options: Required<Omit<RefreshOsvDatabaseOptions, 'ecosystems'>>,
): Promise<OsvArchiveRefresh> {
  const url = `${options.baseUrl}/${encodeURIComponent(ecosystem)}/all.zip`;
  const target = osvArchivePath(options.dir, ecosystem);

  const head = await options.fetch(url, { method: 'HEAD' });
  if (!head.ok) throw new OsvDatabaseError(ecosystem, `HEAD returned HTTP ${String(head.status)}`);
  const expected = md5FromGoogHash(head.headers.get('x-goog-hash'));
  if (expected === undefined) throw new OsvDatabaseError(ecosystem, 'the bucket sent no MD5');
  if ((await fileMd5(target)) === expected) {
    // The modification time records the last refresh, current or not, so `npm run
    // trial:health` can tell a database checked today from one left alone for weeks.
    const now = new Date();
    await utimes(target, now, now);
    return { ecosystem, status: 'current', bytes: (await stat(target)).size };
  }

  const response = await options.fetch(url);
  if (!response.ok || response.body === null) {
    throw new OsvDatabaseError(ecosystem, `GET returned HTTP ${String(response.status)}`);
  }
  // The archive may have been replaced between HEAD and GET: check against the GET's own MD5.
  const md5 = md5FromGoogHash(response.headers.get('x-goog-hash'));
  if (md5 === undefined) throw new OsvDatabaseError(ecosystem, 'the bucket sent no MD5');

  await mkdir(join(options.dir, OSV_DB_SUBDIR, ecosystem), { recursive: true });
  const partial = `${target}.${randomUUID()}.partial`;
  const hash = createHash('md5');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > options.maxArchiveBytes) {
        callback(new OsvDatabaseError(ecosystem, 'the archive is larger than the limit'));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(partial));
    if (hash.digest('base64') !== md5) {
      throw new OsvDatabaseError(ecosystem, 'the download does not match its MD5');
    }
    // Atomic on one filesystem: a scan reading the old archive keeps its open file.
    await rename(partial, target);
  } finally {
    await rm(partial, { force: true });
  }
  return { ecosystem, status: 'downloaded', bytes };
}

/**
 * Download (or confirm) each ecosystem's archive into `dir`, one at a time. Each archive is
 * checked against the bucket's MD5 and moved into place atomically, so a scan never reads a
 * partial file. Run it outside the sandbox, at least daily: OSV publishes updates many times a
 * day. Throws `OsvDatabaseError` on the first failure; archives already refreshed stay.
 */
export async function refreshOsvDatabase(
  options: RefreshOsvDatabaseOptions,
): Promise<OsvArchiveRefresh[]> {
  if (!isAbsolutePath(options.dir)) {
    throw new ScannerConfigError('osv database: dir must be an absolute path');
  }
  const ecosystems = options.ecosystems ?? DEFAULT_OSV_ECOSYSTEMS;
  for (const ecosystem of ecosystems) {
    if (!ECOSYSTEM_NAME.test(ecosystem)) {
      throw new ScannerConfigError('osv database: ecosystem names are letters, digits and dots');
    }
  }
  const resolved = {
    dir: options.dir,
    fetch: options.fetch ?? fetch,
    baseUrl: options.baseUrl ?? OSV_DB_BASE_URL,
    maxArchiveBytes: options.maxArchiveBytes ?? OSV_DB_MAX_ARCHIVE_BYTES,
  };
  const results: OsvArchiveRefresh[] = [];
  for (const ecosystem of ecosystems) {
    results.push(await refreshArchive(ecosystem, resolved));
  }
  return results;
}
