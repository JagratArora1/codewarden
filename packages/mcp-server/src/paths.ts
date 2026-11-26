import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export class PathNotAllowedError extends Error {
  constructor(requested: string) {
    super(`Path is outside the allowed scan roots: ${requested}`);
    this.name = 'PathNotAllowedError';
  }
}

/** No allowed roots are configured, so every path is refused. */
export class NoAllowedRootsError extends Error {
  constructor() {
    super(
      'No scan roots are allowed: set CODEWARDEN_MCP_ALLOWED_ROOTS in the MCP server environment to the directories it may scan.',
    );
    this.name = 'NoAllowedRootsError';
  }
}

/** The requested path passed the lexical check but is not an existing directory. */
export class NotADirectoryError extends Error {
  constructor(requested: string) {
    super(`Not an existing directory: ${requested}`);
    this.name = 'NotADirectoryError';
  }
}

/** True when `candidate` is `root` or lies beneath it (lexically; both must be absolute). */
export function isInsideRoot(
  root: string,
  candidate: string,
  platformPath: path.PlatformPath = path,
): boolean {
  const relative = platformPath.relative(root, candidate);
  return !(
    relative === '..' ||
    relative.startsWith(`..${platformPath.sep}`) ||
    platformPath.isAbsolute(relative)
  );
}

/**
 * Resolve a path requested by an MCP client and confirm it sits inside one of the allowed roots.
 * An agent (or a prompt injection steering it) must not be able to point the scanners at
 * arbitrary directories such as ~/.ssh. This is the lexical check only: relative paths resolve
 * against the roots and `..` cannot climb out. `resolveAllowedDirectory` adds the realpath check
 * that defeats symlinks.
 */
export function resolveScanPath(
  requested: string,
  allowedRoots: readonly string[],
  platformPath: path.PlatformPath = path,
): string {
  if (allowedRoots.length === 0) {
    throw new PathNotAllowedError(requested);
  }
  for (const root of allowedRoots) {
    const resolvedRoot = platformPath.resolve(root);
    const resolved = platformPath.resolve(resolvedRoot, requested);
    if (isInsideRoot(resolvedRoot, resolved, platformPath)) {
      return resolved;
    }
  }
  throw new PathNotAllowedError(requested);
}

const realpathOrUndefined = (target: string): Promise<string | undefined> =>
  realpath(target).catch(() => undefined);

/**
 * Resolve `requested` to the real path of a directory inside an allowed root (PLAN task 5.1):
 *   1. the lexical check (`resolveScanPath`) refuses `..` escapes and outside paths before the
 *      file system is touched;
 *   2. realpath resolves every symlink and junction in the result, and the real path must still
 *      be inside a root's real path, so a link inside a root that points elsewhere is refused;
 *   3. the real path must be a directory.
 * The caller scans the returned real path, never the requested string, so what was checked is
 * what is scanned. Roots that don't exist (yet) are skipped. Roots are resolved on every call,
 * so a root that is itself a symlink works and one created after start-up is picked up.
 */
export async function resolveAllowedDirectory(
  requested: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) throw new NoAllowedRootsError();
  const realRoots = (await Promise.all(allowedRoots.map(realpathOrUndefined))).filter(
    (root): root is string => root !== undefined,
  );
  // Accept a request written against either a root as configured or its real path.
  const candidate = resolveScanPath(requested, [...allowedRoots, ...realRoots]);
  const real = await realpathOrUndefined(candidate);
  if (real === undefined) throw new NotADirectoryError(requested);
  if (!realRoots.some((root) => isInsideRoot(root, real))) {
    throw new PathNotAllowedError(requested);
  }
  const info = await stat(real).catch(() => undefined);
  if (info?.isDirectory() !== true) throw new NotADirectoryError(requested);
  return real;
}
