import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  ConfigError,
  createLocalRunner,
  createTriageClient,
  hasTriageCredentials,
  isOpenAITriageModel,
  isSeverityAtLeast,
  lifetimeBudgetNotice,
  loadCoreConfig,
  parseUnifiedDiff,
  PROVIDER_LABELS,
  scanDirectory,
  triageFindings,
  type CreateMessage,
  type CreateResponse,
  type Env,
  type ParsedDiff,
  type ReviewContext,
  type ScannerRunner,
  type ScanReport,
  type SpendLedger,
  type TriageProvider,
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
  /** Sends OpenAI triage requests (provider `openai`). Default: the SDK with OPENAI_API_KEY. */
  readonly createResponse?: CreateResponse;
  /** The lifetime spend ledger (D77). Default: the file at CODEWARDEN_SPEND_LEDGER. */
  readonly spendLedger?: SpendLedger;
}

/** The provider a `--model` ID belongs to. */
const providerOfModel = (model: string): TriageProvider =>
  isOpenAITriageModel(model) ? 'openai' : 'anthropic';

/** What `scan` prints when the provider's key is missing (names only, never values). */
const NO_CREDENTIALS: Readonly<Record<TriageProvider, string>> = {
  anthropic:
    'codewarden: no Anthropic credentials (ANTHROPIC_API_KEY), so triage is skipped; showing unreviewed scanner findings.\n',
  openai:
    'codewarden: no OpenAI credentials (OPENAI_API_KEY), so triage is skipped; showing unreviewed scanner findings.\n',
};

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
      const env = deps.env ?? process.env;
      const config = loadCliConfig(env);
      // Triage settings are checked before any scanner runs, so a wrong --model fails fast.
      const core = options.triage ? loadCoreConfig(env) : undefined;
      const provider = core?.triage.provider ?? 'anthropic';
      if (core !== undefined && options.model !== undefined) {
        if (providerOfModel(options.model) !== provider) {
          throw new UsageError(
            `--model ${options.model} is not a model of the configured provider, ${PROVIDER_LABELS[provider]} (CODEWARDEN_TRIAGE_PROVIDER=${provider})`,
          );
        }
      }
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
      if (core !== undefined && !hasTriageCredentials(env, provider)) {
        writeErr(NO_CREDENTIALS[provider]);
      } else if (core !== undefined) {
        const model = options.model ?? core.triage.model;
        const effort = options.effort ?? core.triage.effort;
        const run = await triageFindings(report.findings, {
          client: createTriageClient(core, env, 'cli', {
            createMessage: deps.createMessage,
            createResponse: deps.createResponse,
            ledger: deps.spendLedger,
          }),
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
      // Text output carries the lifetime-budget notice in its summary; JSON and SARIF keep stdout
      // machine-readable, so the notice also goes to stderr for them.
      const notice = lifetimeBudgetNotice(triage?.run.lifetimeBudget);
      if (notice !== undefined && options.format !== 'text') {
        writeErr(`codewarden: ${notice.text}\n`);
      }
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
