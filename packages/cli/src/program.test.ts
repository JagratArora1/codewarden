import { CommanderError } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VERSION } from '@codewarden/core';
import { buildProgram, type ScanOptions } from './program.js';

function harness() {
  const out: string[] = [];
  const err: string[] = [];
  const scan = vi.fn((_target: string, _options: ScanOptions) => Promise.resolve(0));
  const program = buildProgram({
    scan,
    writeOut: (text) => out.push(text),
    writeErr: (text) => err.push(text),
  });
  program.exitOverride();
  for (const command of program.commands) command.exitOverride();
  return { program, scan, out, err };
}

const argv = (...args: string[]) => ['node', 'codewarden', ...args];

describe('codewarden CLI', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('prints the package version', async () => {
    const { program, out } = harness();
    await expect(program.parseAsync(argv('--version'))).rejects.toBeInstanceOf(CommanderError);
    expect(out.join('')).toContain(VERSION);
  });

  it('passes the target and default options to the scan handler', async () => {
    const { program, scan } = harness();
    await program.parseAsync(argv('scan', './some/repo'));
    expect(scan).toHaveBeenCalledWith('./some/repo', { format: 'text', triage: true });
    expect(process.exitCode).toBe(0);
  });

  it('supports --format sarif and --no-triage', async () => {
    const { program, scan } = harness();
    await program.parseAsync(argv('scan', 'change.diff', '--format', 'sarif', '--no-triage'));
    expect(scan).toHaveBeenCalledWith('change.diff', { format: 'sarif', triage: false });
  });

  it('rejects an unknown output format before scanning anything', async () => {
    const { program, scan, err } = harness();
    await expect(program.parseAsync(argv('scan', '.', '--format', 'xml'))).rejects.toBeInstanceOf(
      CommanderError,
    );
    expect(scan).not.toHaveBeenCalled();
    expect(err.join('')).toMatch(/expected one of: text, json, sarif/);
  });

  it('requires a scan target', async () => {
    const { program, scan } = harness();
    await expect(program.parseAsync(argv('scan'))).rejects.toBeInstanceOf(CommanderError);
    expect(scan).not.toHaveBeenCalled();
  });
});
