import path from 'node:path';

export class PathNotAllowedError extends Error {
  constructor(requested: string) {
    super(`Path is outside the allowed scan roots: ${requested}`);
    this.name = 'PathNotAllowedError';
  }
}

/**
 * Resolve a path requested by an MCP client and confirm it sits inside one of the allowed roots.
 * An agent (or a prompt injection steering it) must not be able to point the scanners at
 * arbitrary directories such as ~/.ssh. Symlinks are re-checked with realpath in M5.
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
    const relative = platformPath.relative(resolvedRoot, resolved);
    const escapes =
      relative === '..' ||
      relative.startsWith(`..${platformPath.sep}`) ||
      platformPath.isAbsolute(relative);
    if (!escapes) {
      return resolved;
    }
  }
  throw new PathNotAllowedError(requested);
}
