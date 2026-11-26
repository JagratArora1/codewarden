import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScannerConfigError } from './types.js';
import {
  DEFAULT_OSV_ECOSYSTEMS,
  md5FromGoogHash,
  osvArchivePath,
  OsvDatabaseError,
  refreshOsvDatabase,
} from './osv-database.js';

const md5 = (data: Buffer): string => createHash('md5').update(data).digest('base64');

interface FakeBucket {
  readonly fetch: typeof fetch;
  readonly calls: { method: string; url: string }[];
}

/** A stand-in for the OSV bucket: no network. `archives` maps ecosystem → bytes. */
function fakeBucket(
  archives: Record<string, Buffer>,
  options: { readonly hash?: (data: Buffer) => string | null; readonly status?: number } = {},
): FakeBucket {
  const calls: { method: string; url: string }[] = [];
  const fakeFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const method = init?.method ?? 'GET';
    calls.push({ method, url });
    const ecosystem = decodeURIComponent(url.split('/').at(-2) ?? '');
    const data = archives[ecosystem];
    if (data === undefined || options.status !== undefined) {
      return Promise.resolve(new Response(null, { status: options.status ?? 404 }));
    }
    const hash =
      options.hash === undefined ? `crc32c=AAAAAA==,md5=${md5(data)}` : options.hash(data);
    const headers = new Headers(hash === null ? {} : { 'x-goog-hash': hash });
    return Promise.resolve(
      new Response(method === 'HEAD' ? null : new Uint8Array(data), { status: 200, headers }),
    );
  };
  return { fetch: fakeFetch, calls };
}

describe('refreshOsvDatabase', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codewarden-osv-db-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const npm = Buffer.from('npm archive bytes');
  const pypi = Buffer.from('PyPI archive bytes, a little longer');

  it('downloads each archive to where OSV-Scanner 2.7.0 reads it', async () => {
    const bucket = fakeBucket({ npm, PyPI: pypi });
    const results = await refreshOsvDatabase({
      dir,
      ecosystems: ['npm', 'PyPI'],
      fetch: bucket.fetch,
      baseUrl: 'https://bucket.test',
    });
    expect(results).toEqual([
      { ecosystem: 'npm', status: 'downloaded', bytes: npm.length },
      { ecosystem: 'PyPI', status: 'downloaded', bytes: pypi.length },
    ]);
    expect(osvArchivePath(dir, 'npm')).toBe(join(dir, 'osv-scalibr', 'npm', 'all.zip'));
    expect(readFileSync(osvArchivePath(dir, 'npm'))).toEqual(npm);
    expect(readFileSync(osvArchivePath(dir, 'PyPI'))).toEqual(pypi);
    expect(bucket.calls[0]).toEqual({ method: 'HEAD', url: 'https://bucket.test/npm/all.zip' });
  });

  it('skips the download when the local archive already matches', async () => {
    await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({ npm }).fetch });
    const again = fakeBucket({ npm });
    const results = await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: again.fetch });
    expect(results).toEqual([{ ecosystem: 'npm', status: 'current', bytes: npm.length }]);
    expect(again.calls.map((call) => call.method)).toEqual(['HEAD']);
  });

  it('marks a current archive as refreshed, so its age shows the last check', async () => {
    await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({ npm }).fetch });
    const longAgo = new Date('2026-01-01T00:00:00Z');
    utimesSync(osvArchivePath(dir, 'npm'), longAgo, longAgo);
    const before = Date.now();
    await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({ npm }).fetch });
    // Filesystem timestamps can be coarser than the clock: allow a few seconds.
    expect(statSync(osvArchivePath(dir, 'npm')).mtimeMs).toBeGreaterThan(before - 5_000);
  });

  it('replaces an outdated archive', async () => {
    await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({ npm }).fetch });
    const newer = Buffer.from('newer npm archive');
    await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({ npm: newer }).fetch });
    expect(readFileSync(osvArchivePath(dir, 'npm'))).toEqual(newer);
  });

  it('keeps the old archive and no partial file when a download fails its checksum', async () => {
    await refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({ npm }).fetch });
    const corrupt = fakeBucket(
      { npm: Buffer.from('tampered') },
      { hash: () => `md5=${md5(Buffer.from('something else'))}` },
    );
    await expect(
      refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: corrupt.fetch }),
    ).rejects.toThrow(OsvDatabaseError);
    expect(readFileSync(osvArchivePath(dir, 'npm'))).toEqual(npm);
    expect(readdirSync(join(dir, 'osv-scalibr', 'npm'))).toEqual(['all.zip']);
  });

  it('refuses archives without an MD5, HTTP errors and oversized downloads', async () => {
    await expect(
      refreshOsvDatabase({
        dir,
        ecosystems: ['npm'],
        fetch: fakeBucket({ npm }, { hash: () => 'crc32c=AAAAAA==' }).fetch,
      }),
    ).rejects.toThrow('the bucket sent no MD5');
    await expect(
      refreshOsvDatabase({ dir, ecosystems: ['npm'], fetch: fakeBucket({}).fetch }),
    ).rejects.toThrow('HTTP 404');
    await expect(
      refreshOsvDatabase({
        dir,
        ecosystems: ['npm'],
        fetch: fakeBucket({ npm }).fetch,
        maxArchiveBytes: 4,
      }),
    ).rejects.toThrow('larger than the limit');
    expect(existsSync(osvArchivePath(dir, 'npm'))).toBe(false);
    expect(readdirSync(join(dir, 'osv-scalibr', 'npm'))).toEqual([]);
  });

  it('encodes ecosystem names in URLs', async () => {
    const bucket = fakeBucket({ 'GitHub Actions': npm });
    await refreshOsvDatabase({
      dir,
      ecosystems: ['GitHub Actions'],
      fetch: bucket.fetch,
      baseUrl: 'https://bucket.test',
    });
    expect(bucket.calls[0]?.url).toBe('https://bucket.test/GitHub%20Actions/all.zip');
  });

  it.each(['../etc', 'npm/../../x', '', '.', 'a\\b'])(
    'refuses the ecosystem name %j',
    async (name) => {
      await expect(
        refreshOsvDatabase({ dir, ecosystems: [name], fetch: fakeBucket({}).fetch }),
      ).rejects.toThrow(ScannerConfigError);
    },
  );

  it('refuses a relative directory', async () => {
    await expect(
      refreshOsvDatabase({ dir: 'osv-db', fetch: fakeBucket({}).fetch }),
    ).rejects.toThrow(ScannerConfigError);
  });

  it('covers the common lockfile ecosystems by default', () => {
    expect(DEFAULT_OSV_ECOSYSTEMS).toEqual(
      expect.arrayContaining(['npm', 'PyPI', 'Go', 'crates.io', 'Maven', 'RubyGems']),
    );
  });
});

describe('md5FromGoogHash', () => {
  it('reads the MD5 from the header, in either order', () => {
    const value = md5(Buffer.from('x'));
    expect(md5FromGoogHash(`crc32c=PJ/wLA==,md5=${value}`)).toBe(value);
    expect(md5FromGoogHash(`md5=${value}, crc32c=PJ/wLA==`)).toBe(value);
    expect(md5FromGoogHash('crc32c=PJ/wLA==')).toBeUndefined();
    expect(md5FromGoogHash(null)).toBeUndefined();
    expect(md5FromGoogHash('md5=not-base64')).toBeUndefined();
  });
});
