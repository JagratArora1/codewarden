import { Command, InvalidArgumentError, Option } from 'commander';
import { VERSION } from '@codewarden/core';

export const OUTPUT_FORMATS = ['text', 'json', 'sarif'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface ScanOptions {
  readonly format: OutputFormat;
  /** When false, print raw scanner findings without sending anything to Claude. */
  readonly triage: boolean;
}

export type ScanHandler = (target: string, options: ScanOptions) => Promise<number>;

export interface ProgramDeps {
  /** Runs a scan and resolves to the process exit code. Injected so tests never run scanners. */
  readonly scan?: ScanHandler;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
}

/** Placeholder until milestone M1 wires in the scanner adapters. */
export const notImplementedScan: ScanHandler = (target) => {
  console.error(`codewarden scan ${target}: not implemented yet (milestone M1). See docs/PLAN.md.`);
  return Promise.resolve(2);
};

function parseFormat(value: string): OutputFormat {
  const match = OUTPUT_FORMATS.find((format) => format === value);
  if (!match) {
    throw new InvalidArgumentError(`expected one of: ${OUTPUT_FORMATS.join(', ')}`);
  }
  return match;
}

export function buildProgram(deps: ProgramDeps = {}): Command {
  const scan = deps.scan ?? notImplementedScan;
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
        .argParser(parseFormat)
        .default('text'),
    )
    .option('--no-triage', 'skip Claude triage and print raw scanner findings')
    .action(async (target: string, options: ScanOptions) => {
      process.exitCode = await scan(target, { format: options.format, triage: options.triage });
    });

  return program;
}
