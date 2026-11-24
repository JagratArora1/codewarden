import { Command, InvalidArgumentError, Option } from 'commander';
import {
  EFFORT_LEVELS,
  SCANNER_TOOLS,
  VERSION,
  type Effort,
  type ScannerTool,
} from '@codewarden/core';
import {
  FAIL_ON_LEVELS,
  OUTPUT_FORMATS,
  type FailOn,
  type OutputFormat,
  type ScanHandler,
  type ScanOptions,
} from './options.js';
import { createScanHandler } from './scan.js';

export interface ProgramDeps {
  /** Runs a scan and resolves to the process exit code. Injected so tests never run scanners. */
  readonly scan?: ScanHandler;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
}

function oneOf<T extends string>(allowed: readonly T[]): (value: string) => T {
  return (value) => {
    const match = allowed.find((candidate) => candidate === value);
    if (match === undefined) {
      throw new InvalidArgumentError(`expected one of: ${allowed.join(', ')}`);
    }
    return match;
  };
}

function parseModel(value: string): string {
  if (!/^claude-[a-z0-9.-]+$/u.test(value)) {
    throw new InvalidArgumentError('expected a Claude model ID such as claude-opus-5-5');
  }
  return value;
}

function parseScanners(value: string): ScannerTool[] {
  const parse = oneOf(SCANNER_TOOLS);
  const tools = value.split(',').map((name) => parse(name.trim()));
  return [...new Set(tools)];
}

const HELP_AFTER = `
Targets:
  A directory is scanned whole. A file is read as a unified diff (git diff, format-patch or
  diff -u) of the repository at --root, and only findings on changed lines are reported.

Output formats:
  text   human-readable list, most severe first (scanner text is escaped for the terminal)
  json   every finding and scanner summary
  sarif  SARIF 2.1.0, one run for codewarden

Exit codes:
  0  every scanner ran and no finding reached --fail-on
  1  every scanner ran and at least one finding reached --fail-on
  2  usage or configuration error, or a scanner failed (an incomplete scan is never clean)

Triage:
  Runs only when ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is set; otherwise the scan is
  reported unreviewed. With triage, --fail-on uses the triaged severity and ignores findings
  judged false positives, except secrets and scanner-critical findings, which can't be dismissed.

Configuration (environment):
  CODEWARDEN_SEMGREP_BIN, CODEWARDEN_GITLEAKS_BIN, CODEWARDEN_OSV_SCANNER_BIN
      scanner executables (default: semgrep, gitleaks, osv-scanner on PATH)
  CODEWARDEN_SCAN_TIMEOUT_SECONDS
      limit per scanner run (default 300)

Scanners run as local processes with a minimal environment: use this on code you trust, or in
the Docker sandbox. OSV-Scanner sends package names and versions to the OSV API.`;

export function buildProgram(deps: ProgramDeps = {}): Command {
  const scan = deps.scan ?? createScanHandler();
  const program = new Command()
    .name('codewarden')
    .description('AI security review for code and pull requests')
    .version(VERSION)
    .showHelpAfterError();

  if (deps.writeOut ?? deps.writeErr) {
    program.configureOutput({
      ...(deps.writeOut ? { writeOut: deps.writeOut } : {}),
      ...(deps.writeErr ? { writeErr: deps.writeErr } : {}),
    });
  }

  program
    .command('scan')
    .description('Scan a directory or a unified diff (.diff/.patch) for security issues')
    .argument('<target>', 'path to a directory, or to a unified diff file')
    .addOption(
      new Option('-f, --format <format>', `output format (${OUTPUT_FORMATS.join(' | ')})`)
        .argParser(oneOf<OutputFormat>(OUTPUT_FORMATS))
        .default('text'),
    )
    .addOption(
      new Option(
        '--fail-on <severity>',
        `lowest severity that makes the exit code 1 (${FAIL_ON_LEVELS.join(' | ')})`,
      )
        .argParser(oneOf<FailOn>(FAIL_ON_LEVELS))
        .default('high'),
    )
    .option('--root <dir>', 'for a diff target: the repository the diff applies to (default: .)')
    .addOption(
      new Option(
        '--scanners <list>',
        `comma-separated scanners to run (${SCANNER_TOOLS.join(',')})`,
      )
        .argParser(parseScanners)
        .default([...SCANNER_TOOLS]),
    )
    .option(
      '--honour-suppressions',
      'respect nosemgrep, gitleaks:allow and osv-scanner.toml in the scanned code',
      false,
    )
    .option('--no-triage', 'skip Claude triage and print raw scanner findings')
    .addOption(
      new Option('--model <id>', 'triage model (default: CODEWARDEN_TRIAGE_MODEL)').argParser(
        parseModel,
      ),
    )
    .addOption(
      new Option('--effort <level>', `triage effort (${EFFORT_LEVELS.join(' | ')})`).argParser(
        oneOf<Effort>(EFFORT_LEVELS),
      ),
    )
    .addHelpText('after', HELP_AFTER)
    .action(async (target: string, options: ScanOptions) => {
      process.exitCode = await scan(target, {
        format: options.format,
        triage: options.triage,
        failOn: options.failOn,
        root: options.root,
        scanners: options.scanners,
        honourSuppressions: options.honourSuppressions,
        model: options.model,
        effort: options.effort,
      });
    });

  return program;
}
