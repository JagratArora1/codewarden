import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import ts from 'typescript';
import {
  parseUnifiedDiff,
  scanDirectory,
  type Finding,
  type ScannerRunner,
} from '@codewarden/core';
import type { FixCheck } from './dataset.js';

/**
 * Deterministic fix acceptability (task 3.7, v0.1). The model's patch is untrusted: it may touch
 * only the finding's file, and it is applied with `git apply` (which refuses `..` and absolute
 * paths) to a copy of that one file in a temporary directory, with the host's git config shut
 * out. Nothing in it is executed: "compiles" is a syntax-only parse (`node --check` for
 * JavaScript, TypeScript's syntactic diagnostics for TypeScript). The LLM-judged "rubric" check
 * waits for an API key (D38).
 */

export const FIX_CHECK_STATUSES = ['passed', 'failed', 'invalid-patch', 'not-applicable'] as const;
export type FixCheckStatus = (typeof FIX_CHECK_STATUSES)[number];

export interface FixCheckResult {
  readonly status: FixCheckStatus;
  /** Why, in fixed words (never the patch or the code). */
  readonly reason: string;
}

export interface FixCheckInput {
  readonly check: FixCheck;
  readonly finding: Finding;
  /** The model's unified diff. */
  readonly patch: string;
  /** The scan root the finding's path is relative to. */
  readonly root: string;
}

export interface FixCheckDeps {
  /** Re-runs the finding's scanner for `scanner-clears`; without it that check is not applicable. */
  readonly runner?: ScannerRunner;
}

const PROCESS_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 1024 * 1024;
const JAVASCRIPT = new Set(['.js', '.cjs', '.mjs']);
const TYPESCRIPT = new Set(['.ts', '.cts', '.mts', '.tsx']);

const result = (status: FixCheckStatus, reason: string): FixCheckResult => ({ status, reason });

function run(command: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return new Promise<{ readonly code: number }>((resolve) => {
    execFile(
      command,
      [...args],
      { cwd, env, timeout: PROCESS_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, windowsHide: true },
      (error) => {
        resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1 });
      },
    );
  });
}

/** Applies the patch to a copy of the finding's file; returns the temporary root, or a reason. */
async function applyPatch(
  input: FixCheckInput,
): Promise<{ readonly root: string } | { readonly invalid: string }> {
  const path = input.finding.location.path;
  const files = parseUnifiedDiff(input.patch).files;
  if (files.length === 0) return { invalid: 'the patch is not a unified diff' };
  for (const file of files) {
    if (file.newPath !== path || (file.oldPath !== undefined && file.oldPath !== path)) {
      return { invalid: "the patch touches a file other than the finding's" };
    }
  }
  const root = await mkdtemp(join(tmpdir(), 'codewarden-fix-'));
  const parts = path.split('/');
  await mkdir(join(root, 'tree', ...parts.slice(0, -1)), { recursive: true });
  await copyFile(join(input.root, ...parts), join(root, 'tree', ...parts));
  await writeFile(
    join(root, 'patch.diff'),
    input.patch.endsWith('\n') ? input.patch : `${input.patch}\n`,
  );
  await writeFile(join(root, 'gitconfig'), '');
  const applied = await run(
    'git',
    ['apply', '--whitespace=nowarn', '--recount', join(root, 'patch.diff')],
    join(root, 'tree'),
    {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
      GIT_TERMINAL_PROMPT: '0',
    },
  );
  if (applied.code !== 0) {
    await rm(root, { recursive: true, force: true });
    return { invalid: 'git apply refused the patch' };
  }
  return { root: join(root, 'tree') };
}

async function compiles(file: string): Promise<FixCheckResult> {
  const extension = extname(file).toLowerCase();
  if (JAVASCRIPT.has(extension)) {
    const { code } = await run(process.execPath, ['--check', file], dirname(file));
    return code === 0
      ? result('passed', 'the patched file parses')
      : result('failed', 'the patched file has a syntax error');
  }
  if (TYPESCRIPT.has(extension)) {
    const output = ts.transpileModule(await readFile(file, 'utf8'), {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    return (output.diagnostics ?? []).length === 0
      ? result('passed', 'the patched file parses')
      : result('failed', 'the patched file has a syntax error');
  }
  return result(
    'not-applicable',
    `no syntax check for ${extension || 'files without an extension'}`,
  );
}

async function scannerClears(
  input: FixCheckInput,
  root: string,
  runner: ScannerRunner,
): Promise<FixCheckResult> {
  const report = await scanDirectory({
    root,
    runner,
    tools: [input.finding.tool],
    suppressions: 'ignore',
  });
  if (!report.complete) return result('not-applicable', 'the scanner failed on the patched file');
  const stillThere = report.findings.some(
    (finding) =>
      finding.ruleId === input.finding.ruleId &&
      finding.location.path === input.finding.location.path,
  );
  return stillThere
    ? result('failed', 'the rule still fires on the patched file')
    : result('passed', 'the rule no longer fires on the patched file');
}

/** Runs one deterministic fix check on the model's patch. */
export async function checkFix(
  input: FixCheckInput,
  deps: FixCheckDeps = {},
): Promise<FixCheckResult> {
  if (input.check === 'rubric') {
    return result('not-applicable', 'the LLM-judged rubric waits for an API key (D38)');
  }
  if (input.check === 'scanner-clears' && deps.runner === undefined) {
    return result('not-applicable', 'no scanner is configured for this run');
  }
  const applied = await applyPatch(input);
  if ('invalid' in applied) return result('invalid-patch', applied.invalid);
  try {
    if (input.check === 'compiles') {
      return await compiles(join(applied.root, ...input.finding.location.path.split('/')));
    }
    const runner = deps.runner;
    if (runner === undefined)
      return result('not-applicable', 'no scanner is configured for this run');
    return await scannerClears(input, applied.root, runner);
  } finally {
    await rm(dirname(applied.root), { recursive: true, force: true });
  }
}
