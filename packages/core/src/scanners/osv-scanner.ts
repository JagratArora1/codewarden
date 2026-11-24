import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { buildFindings, type FindingDraft } from '../finding.js';
import { describeIssues } from '../issues.js';
import { parseScanRoot, toScanRelativePath, type ScanRoot } from '../scan-path.js';
import {
  compareSeverity,
  severityFromCvssScore,
  severityFromGhsa,
  type Severity,
} from '../severity.js';
import {
  ScannerConfigError,
  ScannerOutputError,
  type ScannerCommand,
  type ScannerOutput,
} from './types.js';
import { isAbsolutePath } from './util.js';

/** codewarden's OSV-Scanner config: empty on purpose, always passed explicitly (D28). */
export const OSV_SCANNER_CONFIG_FILE = fileURLToPath(
  new URL('../../rules/osv-scanner/osv-scanner.toml', import.meta.url),
);

/** Severity for an advisory that carries no CVSS score and no GHSA label. */
export const OSV_DEFAULT_SEVERITY: Severity = 'medium';

export interface OsvScannerCommandOptions {
  /** Absolute path of an OSV-Scanner config. Defaults to `OSV_SCANNER_CONFIG_FILE`. */
  readonly config?: string;
  /**
   * `ignore` (the default) always passes `--config`, so an `osv-scanner.toml` in the scanned
   * repository can't ignore advisories, and `--no-ignore`, so `.gitignore` can't hide a lockfile.
   * `honour` omits both (for scanning your own repository).
   */
  readonly suppressions?: 'ignore' | 'honour';
}

/**
 * The OSV-Scanner command for a recursive scan of the working directory's lockfiles (flags
 * verified against OSV-Scanner 2.7.0, 2026-11-24). JSON output, because it carries fixed
 * versions, scores and CWE IDs that the SARIF output lacks. `--config` is always set (a repo's
 * `osv-scanner.toml` can ignore advisories), call analysis is off (its help says it can run
 * build scripts), and a repository without lockfiles is a normal result, not exit code 128.
 * The default online mode sends package names and versions to the OSV API; the sandbox's
 * offline database is task 6.1 (ARCHITECTURE §12.2).
 */
export function osvScannerCommand(options: OsvScannerCommandOptions = {}): ScannerCommand {
  const config = options.config ?? OSV_SCANNER_CONFIG_FILE;
  if (!isAbsolutePath(config)) {
    throw new ScannerConfigError('osv-scanner: the config must be an absolute path');
  }
  return {
    tool: 'osv-scanner',
    args: [
      'scan',
      'source',
      '--recursive',
      '--format',
      'json',
      // --no-ignore: OSV-Scanner skips files listed in .gitignore, even tracked lockfiles, so a
      // repository could hide its own vulnerable dependencies (found by the M3 track, D44).
      ...((options.suppressions ?? 'ignore') === 'ignore'
        ? ['--config', config, '--no-ignore']
        : []),
      '--allow-no-lockfiles',
      '--no-call-analysis=all',
      '.',
    ],
    env: {},
    // 0: no vulnerabilities; 1: vulnerabilities found. Anything else is a failure.
    okExitCodes: [0, 1],
  };
}

// The subset of OSV-Scanner's JSON output (and of the OSV schema) that codewarden reads,
// validated in layers so one malformed record can't sink the rest.
const OutputSchema = z.object({ results: z.array(z.unknown()).nullable() });
const SourceSchema = z.object({
  source: z.object({ path: z.string().min(1), type: z.string().optional() }),
  packages: z.array(z.unknown()).nullable().optional(),
});
const GroupSchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
  aliases: z.array(z.string()).nullable().optional(),
  max_severity: z.string().optional(),
});
const PackageSchema = z.object({
  package: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    ecosystem: z.string().min(1),
  }),
  vulnerabilities: z.array(z.unknown()).nullable().optional(),
  groups: z.array(GroupSchema).nullable().optional(),
});
const VulnerabilitySchema = z.object({
  id: z.string().min(1),
  summary: z.string().optional(),
  aliases: z.array(z.string()).nullable().optional(),
  affected: z
    .array(
      z.object({
        package: z.object({ name: z.string(), ecosystem: z.string() }).optional(),
        ranges: z
          .array(z.object({ events: z.array(z.object({ fixed: z.string().optional() })) }))
          .nullable()
          .optional(),
      }),
    )
    .nullable()
    .optional(),
  database_specific: z
    .object({
      severity: z.string().optional(),
      cwe_ids: z.array(z.string()).nullable().optional(),
    })
    .optional(),
});
type Package = z.infer<typeof PackageSchema>;
type Group = z.infer<typeof GroupSchema>;
type Vulnerability = z.infer<typeof VulnerabilitySchema>;

export interface ParseOsvScannerOptions {
  /** The scan root as OSV-Scanner saw it (`/src` in the sandbox). */
  readonly root: string;
  /** The OSV-Scanner version the runner observed (the JSON output doesn't carry one). */
  readonly scannerVersion: string;
}

const unique = (values: Iterable<string>): string[] => [...new Set(values)];

function fixedVersions(pkg: Package['package'], vulns: readonly Vulnerability[]): string[] {
  const same = (name: string, ecosystem: string) =>
    name.toLowerCase() === pkg.name.toLowerCase() &&
    ecosystem.toLowerCase() === pkg.ecosystem.toLowerCase();
  return unique(
    vulns.flatMap((vuln) =>
      (vuln.affected ?? [])
        .filter(
          (entry) =>
            entry.package !== undefined && same(entry.package.name, entry.package.ecosystem),
        )
        .flatMap((entry) => (entry.ranges ?? []).flatMap((range) => range.events))
        .flatMap((event) => (event.fixed === undefined ? [] : [event.fixed])),
    ),
  );
}

/** The group's CVSS score if there is one, else the highest GHSA label, else the default. */
function groupSeverity(group: Group, vulns: readonly Vulnerability[]): Severity {
  const score = group.max_severity?.trim();
  // An empty max_severity means "no score", not 0.0.
  const fromScore = score ? severityFromCvssScore(Number(score)) : undefined;
  if (fromScore !== undefined) return fromScore;
  const labels = vulns.flatMap((vuln) => {
    const label = vuln.database_specific?.severity;
    const severity = label === undefined ? undefined : severityFromGhsa(label);
    return severity === undefined ? [] : [severity];
  });
  return labels.sort(compareSeverity).at(-1) ?? OSV_DEFAULT_SEVERITY;
}

function toDraft(
  path: string,
  pkg: Package['package'],
  group: Group,
  vulns: readonly Vulnerability[],
  provenance: FindingDraft['provenance'],
): FindingDraft {
  const [primary = ''] = group.ids;
  const advisoryIds = unique([
    ...group.ids,
    ...(group.aliases ?? []),
    ...vulns.flatMap((vuln) => vuln.aliases ?? []),
  ]);
  const others = advisoryIds.filter((id) => id !== primary);
  const summary = vulns.find((vuln) => vuln.summary !== undefined)?.summary;
  const fixed = fixedVersions(pkg, vulns);
  const message = [
    `${pkg.ecosystem} package ${pkg.name}@${pkg.version} is affected by ${primary}` +
      (others.length > 0 ? ` (also known as ${others.join(', ')})` : '') +
      (summary === undefined ? '.' : `: ${summary.replace(/[.\s]+$/u, '')}.`),
    fixed.length > 0 ? `Fixed in ${fixed.join(', ')}.` : 'No fixed version is listed.',
  ].join(' ');
  return {
    tool: 'osv-scanner',
    category: 'dependency',
    ruleId: primary,
    title: summary ?? `${primary} in ${pkg.name}`,
    message,
    scannerSeverity: groupSeverity(group, vulns),
    // OSV-Scanner reports the lockfile, not a line in it.
    location: { path, startLine: 1, endLine: 1 },
    cwe: vulns.flatMap((vuln) => vuln.database_specific?.cwe_ids ?? []),
    dependency: {
      ecosystem: pkg.ecosystem,
      name: pkg.name,
      version: pkg.version,
      fixedVersions: fixed,
      advisoryIds,
    },
    provenance,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ScannerOutputError('osv-scanner output is not valid JSON');
  }
}

/**
 * Turn OSV-Scanner's JSON output into dependency findings, one per advisory group (OSV-Scanner
 * groups aliases of the same vulnerability). Throws `ScannerOutputError` only when the output is
 * not OSV-Scanner JSON at all; malformed records become problems.
 */
export function parseOsvScannerJson(text: string, options: ParseOsvScannerOptions): ScannerOutput {
  const root: ScanRoot | undefined = parseScanRoot(options.root);
  if (root === undefined)
    throw new ScannerConfigError('osv-scanner: root must be an absolute path');
  const output = OutputSchema.safeParse(parseJson(text));
  if (!output.success) {
    throw new ScannerOutputError(
      `not OSV-Scanner JSON: ${describeIssues(output.error).join('; ')}`,
    );
  }

  const problems: string[] = [];
  const drafts: FindingDraft[] = [];
  const labels: string[] = [];

  (output.data.results ?? []).forEach((rawSource, sourceIndex) => {
    const source = SourceSchema.safeParse(rawSource);
    if (!source.success) {
      problems.push(
        `source ${sourceIndex}: malformed source: ${describeIssues(source.error).join('; ')}`,
      );
      return;
    }
    const path = toScanRelativePath(source.data.source.path, root);
    if (!path.ok) {
      problems.push(`source ${sourceIndex}: ${path.reason}`);
      return;
    }
    let resultIndex = 0;
    (source.data.packages ?? []).forEach((rawPackage, packageIndex) => {
      const where = `source ${sourceIndex}, package ${packageIndex}`;
      const parsed = PackageSchema.safeParse(rawPackage);
      if (!parsed.success) {
        problems.push(`${where}: malformed package: ${describeIssues(parsed.error).join('; ')}`);
        return;
      }
      const vulns: Vulnerability[] = [];
      (parsed.data.vulnerabilities ?? []).forEach((rawVuln, vulnIndex) => {
        const vuln = VulnerabilitySchema.safeParse(rawVuln);
        if (vuln.success) vulns.push(vuln.data);
        else
          problems.push(
            `${where}, vulnerability ${vulnIndex}: malformed: ${describeIssues(vuln.error).join('; ')}`,
          );
      });
      // One finding per group; without groups, each vulnerability is its own group.
      const groups: Group[] =
        parsed.data.groups ?? vulns.map((vuln) => ({ ids: [vuln.id], aliases: vuln.aliases }));
      groups.forEach((group, groupIndex) => {
        const members = vulns.filter((vuln) => group.ids.includes(vuln.id));
        drafts.push(
          toDraft(path.value, parsed.data.package, group, members, {
            runIndex: sourceIndex,
            resultIndex,
            scannerVersion: options.scannerVersion,
          }),
        );
        labels.push(`${where}, group ${groupIndex}`);
        resultIndex += 1;
      });
    });
  });

  const built = buildFindings(drafts);
  for (const rejected of built.rejected) {
    problems.push(`${labels[rejected.index] ?? 'unknown result'}: ${rejected.issues.join('; ')}`);
  }
  return {
    tool: 'osv-scanner',
    findings: built.findings,
    problems,
    executionSuccessful: undefined,
  };
}
