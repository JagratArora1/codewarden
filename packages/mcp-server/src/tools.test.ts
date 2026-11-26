import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_DIFF_BYTES, MAX_PAGE_SIZE, TOOL_DEFINITIONS } from './tools.js';
import { PathNotAllowedError, resolveScanPath } from './paths.js';

const tool = (name: string) => {
  const found = TOOL_DEFINITIONS.find((definition) => definition.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};

describe('MCP tool definitions', () => {
  it('exposes exactly the planned tools with unique snake_case names', () => {
    const names = TOOL_DEFINITIONS.map((definition) => definition.name);
    expect(names).toEqual(['scan_repo', 'scan_diff', 'explain_finding', 'list_findings']);
    for (const name of names) expect(name).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });

  it('pages list_findings by scan ID, offset and a limit of at most 100', () => {
    const schema = tool('list_findings').inputSchema;
    expect(schema.parse({})).toEqual({ offset: 0, limit: MAX_PAGE_SIZE });
    expect(schema.parse({ scanId: 'scan-12', offset: 100, limit: 5 })).toEqual({
      scanId: 'scan-12',
      offset: 100,
      limit: 5,
    });
    for (const bad of [
      { scanId: 'scan-0' },
      { scanId: 'scan-1/../x' },
      { scanId: 'SCAN-1' },
      { offset: -1 },
      { offset: 2.5 },
      { limit: 0 },
      { limit: MAX_PAGE_SIZE + 1 },
    ]) {
      expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('defaults triage on and rejects an empty path', () => {
    const schema = tool('scan_repo').inputSchema;
    expect(schema.parse({ path: '.' })).toEqual({ path: '.', triage: true });
    expect(schema.safeParse({ path: '' }).success).toBe(false);
  });

  it('refuses diffs over the size cap instead of silently truncating them', () => {
    const schema = tool('scan_diff').inputSchema;
    expect(schema.safeParse({ diff: 'x'.repeat(MAX_DIFF_BYTES + 1) }).success).toBe(false);
    expect(schema.safeParse({ diff: '--- a/x\n+++ b/x\n' }).success).toBe(true);
  });

  it('only accepts opaque finding IDs', () => {
    const schema = tool('explain_finding').inputSchema;
    expect(schema.safeParse({ findingId: 'semgrep_abc-123' }).success).toBe(true);
    expect(schema.safeParse({ findingId: '../../etc/passwd' }).success).toBe(false);
  });
});

describe('resolveScanPath', () => {
  const posix = path.posix;
  const roots = ['/work/repos'];

  it('resolves relative paths inside an allowed root', () => {
    expect(resolveScanPath('meetai', roots, posix)).toBe('/work/repos/meetai');
    expect(resolveScanPath('/work/repos/meetai/src', roots, posix)).toBe('/work/repos/meetai/src');
  });

  it('blocks traversal out of the allowed roots', () => {
    expect(() => resolveScanPath('../../home/user/.ssh', roots, posix)).toThrow(
      PathNotAllowedError,
    );
    expect(() => resolveScanPath('/etc', roots, posix)).toThrow(PathNotAllowedError);
    expect(() => resolveScanPath('/work/repos-evil', roots, posix)).toThrow(PathNotAllowedError);
  });

  it('denies everything when no roots are configured', () => {
    expect(() => resolveScanPath('.', [], posix)).toThrow(PathNotAllowedError);
  });

  it('handles Windows drive letters', () => {
    const win = path.win32;
    expect(resolveScanPath('app', ['C:\\code'], win)).toBe('C:\\code\\app');
    expect(() => resolveScanPath('D:\\secrets', ['C:\\code'], win)).toThrow(PathNotAllowedError);
  });
});
