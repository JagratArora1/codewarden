import { z } from 'zod';

/** Largest unified diff accepted by scan_diff (1 MiB). Bigger inputs are refused, not truncated. */
export const MAX_DIFF_BYTES = 1024 * 1024;

/**
 * The MCP tool surface, defined before the server exists so the contract can be reviewed.
 * Milestone M5 registers these with @modelcontextprotocol/sdk; verify then how the SDK
 * version in use expects input schemas (zod object vs raw shape vs JSON Schema).
 * Every tool is read-only: none of them writes files, posts comments or calls GitHub.
 */
export const TOOL_DEFINITIONS = [
  {
    name: 'scan_repo',
    description:
      'Run SAST, dependency and secret scanners on a local directory and return triaged findings.',
    inputSchema: z.object({
      path: z.string().min(1),
      triage: z.boolean().default(true),
    }),
  },
  {
    name: 'scan_diff',
    description:
      'Scan only the lines changed by a unified diff and return triaged findings for those lines.',
    inputSchema: z.object({
      diff: z
        .string()
        .min(1)
        .refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_DIFF_BYTES, {
          message: `diff must be at most ${MAX_DIFF_BYTES} bytes`,
        }),
      repoPath: z.string().min(1).optional(),
      triage: z.boolean().default(true),
    }),
  },
  {
    name: 'explain_finding',
    description:
      'Explain one finding from a previous scan: why it matters, how exploitable it is, and a minimal fix.',
    inputSchema: z.object({
      findingId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    }),
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]['name'];
