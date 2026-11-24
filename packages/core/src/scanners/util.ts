/** POSIX (`/rules`) or Windows (`C:\rules`) absolute path. Scanner configs must be one. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path);
}
