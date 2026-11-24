import { CommanderError } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VERSION } from '@codewarden/core';
import { buildProgram } from './program.js';
import type { ScanOptions } from './options.js';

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
const DEFAULTS: ScanOptions = {
  format: 'text',
  triage: true,
  failOn: 'high',
  root: undefined,
  scanners: ['semgrep', 'gitleaks', 'osv-scanner'],
  honourSuppressions: false,
  model: undefined,
  effort: undefined,
};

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
    expect(scan).toHaveBeenCalledWith('./some/repo', DEFAULTS);
    expect(process.exitCode).toBe(0);
  });

  it('passes every option through', async () => {
    const { program, scan } = harness();
    await program.parseAsync(
      argv(
        'scan',
        'change.diff',
        '--format',
        'sarif',
        '--no-triage',
        '--fail-on',
        'never',
        '--root',
        '../repo',
        '--scanners',
        'gitleaks, semgrep,gitleaks',
        '--honour-suppressions',
        '--model',
        'claude-sonnet-5-5',
        '--effort',
        'low',
      ),
    );
    expect(scan).toHaveBeenCalledWith('change.diff', {
      format: 'sarif',
      triage: false,
      failOn: 'never',
      root: '../repo',
      scanners: ['gitleaks', 'semgrep'],
      honourSuppressions: true,
      model: 'claude-sonnet-5-5',
      effort: 'low',
    });
  });

  it('sets the process exit code from the handler', async () => {
    const { program, scan } = harness();
    scan.mockResolvedValueOnce(1);
    await program.parseAsync(argv('scan', '.'));
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [['--format', 'xml'], /expected one of: text, json, sarif/u],
    [['--fail-on', 'severe'], /expected one of: critical, high, medium, low, info, never/u],
    [['--scanners', 'semgrep,trivy'], /expected one of: semgrep, gitleaks, osv-scanner/u],
    [['--model', 'gpt-4o'], /expected a Claude model ID/u],
    [['--effort', 'extreme'], /expected one of: low, medium, high, xhigh, max/u],
  ])('rejects %j before scanning anything', async (args, message) => {
    const { program, scan, err } = harness();
    await expect(program.parseAsync(argv('scan', '.', ...args))).rejects.toBeInstanceOf(
      CommanderError,
    );
    expect(scan).not.toHaveBeenCalled();
    expect(err.join('')).toMatch(message);
  });

  it('requires a scan target', async () => {
    const { program, scan } = harness();
    await expect(program.parseAsync(argv('scan'))).rejects.toBeInstanceOf(CommanderError);
    expect(scan).not.toHaveBeenCalled();
  });

  it('documents the exit codes and formats in --help', async () => {
    const { program, out } = harness();
    await expect(program.parseAsync(argv('scan', '--help'))).rejects.toBeInstanceOf(CommanderError);
    const help = out.join('');
    expect(help).toMatch(/Exit codes:\s+0 {2}every scanner ran/u);
    expect(help).toMatch(/2 {2}usage or configuration error, or a scanner failed/u);
    expect(help).toContain('sarif  SARIF 2.1.0');
  });
});
