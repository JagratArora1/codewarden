import { z } from 'zod';

/** Largest unified diff accepted by scan_diff (1 MiB). Bigger inputs are refused, not truncated. */
export const MAX_DIFF_BYTES = 1024 * 1024;

/** Longest path accepted from a client. */
export const MAX_PATH_LENGTH = 4096;

const pathInput = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .refine((value) => !value.includes('\0'), { message: 'must not contain NUL characters' });

/**
 * MCP tool annotations (hints to the client). Every tool is read-only: none writes files, posts
 * comments or calls GitHub, so clients may run them in parallel and repeat them safely. They are
 * not closed-world: with triage on, redacted code excerpts go to the Anthropic API.
 */
export const READ_ONLY_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** list_findings only reads the session's cache: read-only and closed-world (no API call). */
export const READ_ONLY_LOCAL_TOOL = { ...READ_ONLY_TOOL, openWorldHint: false } as const;

/** Most findings one scan result or list_findings page lists. */
export const MAX_PAGE_SIZE = 100;

/** A scan ID as scan results return it: `scan-<n>`. */
export const SCAN_ID_PATTERN = /^scan-[1-9][0-9]{0,9}$/;

/**
 * The MCP tool surface (ARCHITECTURE §8.2, PLAN M5). The server registers these zod object
 * schemas as they are: @modelcontextprotocol/sdk 1.32 accepts a zod 4 object schema as
 * `inputSchema`, validates arguments with it before a handler runs, and lists it to clients as
 * JSON Schema (descriptions included).
 */
export const TOOL_DEFINITIONS = [
  {
    name: 'scan_repo',
    title: 'Scan a local repository',
    description:
      'Run SAST, dependency and secret scanners on a local directory and return triaged findings. ' +
      'The directory must be inside CODEWARDEN_MCP_ALLOWED_ROOTS.',
    inputSchema: z.object({
      path: pathInput.describe(
        'Directory to scan: absolute, or relative to the allowed roots. Must be inside an allowed root.',
      ),
      triage: z
        .boolean()
        .default(true)
        .describe(
          'Ask Claude to triage each finding (needs Anthropic credentials in the server environment).',
        ),
    }),
    annotations: READ_ONLY_TOOL,
  },
  {
    name: 'scan_diff',
    title: 'Scan the lines a diff changes',
    description:
      'Scan only the lines changed by a unified diff and return triaged findings for those lines.',
    inputSchema: z.object({
      diff: z
        .string()
        .min(1)
        .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_DIFF_BYTES, {
          message: `diff must be at most ${MAX_DIFF_BYTES} bytes`,
        })
        .describe(
          'A unified diff (for example `git diff` output) with paths relative to the repository root.',
        ),
      repoPath: pathInput
        .optional()
        .describe(
          'The repository the diff applies to, inside an allowed root. Default: the only allowed root (required when several are allowed).',
        ),
      triage: z
        .boolean()
        .default(true)
        .describe(
          'Ask Claude to triage each finding (needs Anthropic credentials in the server environment).',
        ),
    }),
    annotations: READ_ONLY_TOOL,
  },
  {
    name: 'explain_finding',
    title: 'Explain a finding',
    description:
      'Explain one finding from a previous scan: why it matters, how exploitable it is, and a minimal fix.',
    inputSchema: z.object({
      findingId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .describe(
          'The `id` of a finding returned by scan_repo, scan_diff or list_findings in this session.',
        ),
    }),
    annotations: READ_ONLY_TOOL,
  },
  {
    name: 'list_findings',
    title: 'List the findings of a scan',
    description:
      'Page through every finding of an earlier scan in this session, most severe first (scan results list only the first 100). Runs no scanner and no triage.',
    inputSchema: z.object({
      scanId: z
        .string()
        .regex(SCAN_ID_PATTERN)
        .optional()
        .describe(
          'The `scanId` of a scan_repo or scan_diff result in this session. Default: the latest scan.',
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .max(1_000_000)
        .default(0)
        .describe('How many findings to skip (0 for the first page).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_PAGE_SIZE)
        .default(MAX_PAGE_SIZE)
        .describe(`How many findings to return, at most ${MAX_PAGE_SIZE}.`),
    }),
    annotations: READ_ONLY_LOCAL_TOOL,
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]['name'];
