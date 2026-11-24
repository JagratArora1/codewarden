import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  ConfigError,
  createLocalRunner,
  createMessageFromEnvironment,
  hasAnthropicCredentials,
  isSeverityAtLeast,
  loadCoreConfig,
  parseUnifiedDiff,
  scanDirectory,
  triageFindings,
  type CreateMessage,
  type Env,
  type ParsedDiff,
  type ReviewContext,
  type ScannerRunner,
  type ScanReport,
} from '@codewarden/core';
import { loadCliConfig, type CliConfig } from './config.js';
import { EXIT_CODES, type FailOn, type ScanHandler, type ScanOptions } from './options.js';
import { escapeTerminal, renderReport, triageById, type TriageView } from './render.js';

/** Largest diff file `scan` reads (20 MiB). Bigger inputs are refused, not truncated. */
export const MAX_DIFF_FILE_BYTES = 20 * 1024 * 1024;

export interface ScanHandlerDeps {
  readonly env?: Env;
  readonly cwd?: string;
  /** Build the scanner runner. Default: the local-exec runner with the configured binaries. */
  readonly createRunner?: (config: CliConfig) => ScannerRunner;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
  /** Sends triage requests. Default: the Anthropic SDK client with credentials from the env. */
  readonly createMessage?: CreateMessage;
}

/** Raised for problems with the user's input; printed as-is and mapped to exit code 2. */
class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export function defaultRunner(config: CliConfig): ScannerRunner {
  return createLocalRunner({
    binaries: {
      semgrep: { command: config.binaries.semgrep },
      gitleaks: { command: config.binaries.gitleaks },
      'osv-scanner': { command: config.binaries['osv-scanner'] },
    },
    timeoutMs: config.timeoutSeconds * 1000,
  });
}

/**
 * 2 if any scanner failed (an incomplete scan is never clean), 1 if a finding reaches `failOn`,
 * else 0. With triage, a finding counts at its triaged severity, and one the policy collapsed as a
 * likely false positive doesn't count (secrets and scanner-critical findings are never collapsed).
 */
export function exitCodeFor(report: ScanReport, failOn: FailOn, triage?: TriageView): number {
  if (!report.complete) return EXIT_CODES.error;
  if (failOn === 'never') return EXIT_CODES.clean;
  const triaged = triageById(triage);
  const reached = report.findings.some((finding) => {
    const outcome = triaged.get(finding.id)?.outcome;
    if (outcome?.visibility === 'collapsed') return false;
    return isSeverityAtLeast(outcome?.verdict.severity ?? finding.scannerSeverity, failOn);
  });
  return reached ? EXIT_CODES.findings : EXIT_CODES.clean;
}

/** The review context for the prompt: the diff's changed files, or a whole-repository scan. */
function reviewContextFor(diff: ParsedDiff | undefined): ReviewContext {
  if (diff === undefined) return { mode: 'repository', changedFiles: [] };
  return {
    mode: 'pull-request',
    changedFiles: diff.files.flatMap((file) =>
      file.newPath === undefined ? [] : [{ path: file.newPath, addedLines: file.addedLines }],
    ),
  };
}

interface Target {
  readonly root: string;
  readonly diff: ParsedDiff | undefined;
}

/** A directory is scanned whole; a file is read as a unified diff of the repository at `--root`. */
async function resolveTarget(target: string, options: ScanOptions, cwd: string): Promise<Target> {
  const path = resolve(cwd, target);
  const info = await stat(path).catch(() => undefined);
  if (info === undefined) throw new UsageError(`${escapeTerminal(target)} does not exist`);
  if (info.isDirectory()) return { root: path, diff: undefined };
  if (!info.isFile())
    throw new UsageError(`${escapeTerminal(target)} is neither a directory nor a file`);
  if (info.size > MAX_DIFF_FILE_BYTES) {
    throw new UsageError(`the diff is larger than ${MAX_DIFF_FILE_BYTES} bytes`);
  }
  const root = resolve(cwd, options.root ?? '.');
  const rootInfo = await stat(root).catch(() => undefined);
  if (rootInfo?.isDirectory() !== true) {
    throw new UsageError(`--root ${escapeTerminal(options.root ?? '.')} is not a directory`);
  }
  return { root, diff: parseUnifiedDiff(await readFile(path, 'utf8')) };
}

/** The real `scan` command: run the scanners, render the report, return the exit code. */
export function createScanHandler(deps: ScanHandlerDeps = {}): ScanHandler {
  const writeOut = deps.writeOut ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps.writeErr ?? ((text: string) => process.stderr.write(text));

  return async (target, options) => {
    try {
      const config = loadCliConfig(deps.env ?? process.env);
      const { root, diff } = await resolveTarget(target, options, deps.cwd ?? process.cwd());
      if (diff === undefined && options.root !== undefined) {
        writeErr(
          'codewarden: --root only applies to diff targets; scanning the directory given.\n',
        );
      }
      const report = await scanDirectory({
        root,
        runner: (deps.createRunner ?? defaultRunner)(config),
        tools: options.scanners,
        diff,
        suppressions: options.honourSuppressions ? 'honour' : 'ignore',
      });

      let triage: TriageView | undefined;
      const env = deps.env ?? process.env;
      if (options.triage && !hasAnthropicCredentials(env)) {
        writeErr(
          'codewarden: no Anthropic credentials (ANTHROPIC_API_KEY), so triage is skipped; showing unreviewed scanner findings.\n',
        );
      } else if (options.triage) {
        const core = loadCoreConfig(env);
        const model = options.model ?? core.triage.model;
        const effort = options.effort ?? core.triage.effort;
        const run = await triageFindings(report.findings, {
          create: deps.createMessage ?? createMessageFromEnvironment(),
          model,
          effort,
          root,
          reviewContext: reviewContextFor(diff),
          knownSecrets: report.knownSecrets,
          maxFindings: core.limits.maxFindingsPerPr,
          budgetUsd: core.limits.maxCostUsdPerPr,
        });
        triage = { run, model, effort };
      }

      writeOut(renderReport(report, options.format, { diffMode: diff !== undefined, triage }));
      for (const scanner of report.scanners) {
        if (scanner.error !== undefined) writeErr(`codewarden: ${escapeTerminal(scanner.error)}\n`);
      }
      return exitCodeFor(report, options.failOn, triage);
    } catch (error) {
      if (error instanceof UsageError || error instanceof ConfigError) {
        writeErr(`codewarden scan: ${error.message}\n`);
        return EXIT_CODES.error;
      }
      throw error;
    }
  };
}
