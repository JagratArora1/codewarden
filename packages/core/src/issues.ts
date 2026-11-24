import type { z } from 'zod';

/**
 * Describe zod validation problems as `field.path: reason` lines. zod's messages name the field
 * and the expectation, never the received value, so the result is safe to log even when the
 * input was untrusted or held a secret.
 */
export function describeIssues(error: z.ZodError): string[] {
  return error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
}
