import { posix } from 'node:path';
import { z } from 'zod';
import { isSafeRelativePath } from './finding.js';
import { describeIssues } from './issues.js';
import { DEFAULT_SARIF_LEVEL, type SarifLevel } from './severity.js';
import { toSingleLine } from './text.js';

/**
 * SARIF 2.1.0 reader. Scanner output is untrusted input: the log is validated with zod (only the
 * subset codewarden reads, typed against `@types/sarif` in the tests), each run and each result
 * is validated on its own, and a malformed result is skipped and counted with a value-free
 * reason instead of failing the scan. Only a log that is not SARIF 2.1.0 at all throws.
 */

export const SARIF_LEVELS = ['none', 'note', 'warning', 'error'] as const;
export const SARIF_KINDS = [
  'notApplicable',
  'pass',
  'fail',
  'review',
  'open',
  'informational',
] as const;

const PropertyBagSchema = z.record(z.string(), z.unknown());

export const SarifArtifactLocationSchema = z.object({
  uri: z.string().optional(),
  uriBaseId: z.string().optional(),
  index: z.int().min(-1).optional(),
});

export const SarifRegionSchema = z.object({
  startLine: z.int().min(1).optional(),
  startColumn: z.int().min(1).optional(),
  endLine: z.int().min(1).optional(),
  endColumn: z.int().min(1).optional(),
  snippet: z.object({ text: z.string().optional() }).optional(),
});

export const SarifLocationSchema = z.object({
  physicalLocation: z
    .object({
      artifactLocation: SarifArtifactLocationSchema.optional(),
      region: SarifRegionSchema.optional(),
    })
    .optional(),
});

const MultiformatMessageSchema = z.object({ text: z.string() });

export const SarifRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  shortDescription: MultiformatMessageSchema.optional(),
  fullDescription: MultiformatMessageSchema.optional(),
  help: MultiformatMessageSchema.optional(),
  helpUri: z.string().optional(),
  messageStrings: z.record(z.string(), MultiformatMessageSchema).optional(),
  defaultConfiguration: z.object({ level: z.enum(SARIF_LEVELS).optional() }).optional(),
  properties: PropertyBagSchema.optional(),
});
export type SarifRule = z.infer<typeof SarifRuleSchema>;

export const SarifResultSchema = z.object({
  ruleId: z.string().min(1).optional(),
  ruleIndex: z.int().min(-1).optional(),
  rule: z
    .object({ id: z.string().min(1).optional(), index: z.int().min(-1).optional() })
    .optional(),
  kind: z.enum(SARIF_KINDS).optional(),
  level: z.enum(SARIF_LEVELS).optional(),
  message: z.object({
    text: z.string().optional(),
    id: z.string().optional(),
    arguments: z.array(z.string()).optional(),
  }),
  locations: z.array(SarifLocationSchema).optional(),
  properties: PropertyBagSchema.optional(),
});
export type SarifResult = z.infer<typeof SarifResultSchema>;

const ArtifactSchema = z.object({ location: SarifArtifactLocationSchema.optional() });
const InvocationSchema = z.object({ executionSuccessful: z.boolean() });

export const SarifRunSchema = z.object({
  tool: z.object({
    driver: z.object({
      name: z.string().min(1),
      version: z.string().optional(),
      semanticVersion: z.string().optional(),
      rules: z.array(SarifRuleSchema).optional(),
    }),
  }),
  results: z.array(SarifResultSchema).optional(),
  originalUriBaseIds: z.record(z.string(), SarifArtifactLocationSchema).optional(),
  artifacts: z.array(ArtifactSchema).optional(),
  invocations: z.array(InvocationSchema).optional(),
});

/** The whole-log schema: what `--format sarif` output must satisfy (M1 acceptance). */
export const SarifLogSchema = z.object({
  version: z.literal('2.1.0'),
  runs: z.array(SarifRunSchema),
});

// The reader validates in layers, so one bad run or result can't sink the others.
const LogEnvelopeSchema = z.object({ version: z.literal('2.1.0'), runs: z.array(z.unknown()) });
const RunEnvelopeSchema = z.object({
  tool: z.object({
    driver: z.object({
      name: z.string().min(1),
      version: z.string().optional(),
      semanticVersion: z.string().optional(),
      rules: z.array(z.unknown()).optional(),
    }),
  }),
  // SARIF uses an absent (or null) `results` for "the tool produced no results list".
  results: z.array(z.unknown()).nullable().optional(),
  originalUriBaseIds: z.record(z.string(), SarifArtifactLocationSchema).optional(),
  artifacts: z.array(z.unknown()).optional(),
  invocations: z.array(z.unknown()).optional(),
});
type RunEnvelope = z.infer<typeof RunEnvelopeSchema>;
type ArtifactLocation = z.infer<typeof SarifArtifactLocationSchema>;

export class SarifError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SarifError';
  }
}

export const DEFAULT_MAX_SARIF_RESULTS = 20_000;

export interface ReadSarifOptions {
  /** Absolute path of the scanned directory as the scanner saw it (`/src` in the sandbox). */
  readonly root: string;
  /** Results past this count (across all runs) are not read; they are counted in `truncated`. */
  readonly maxResults?: number;
}

export interface SarifRuleInfo {
  readonly id: string;
  readonly name: string | undefined;
  readonly shortDescription: string | undefined;
  readonly fullDescription: string | undefined;
  readonly helpUri: string | undefined;
  readonly defaultLevel: SarifLevel | undefined;
  /** String entries of `properties.tags` (Semgrep puts CWE and OWASP tags here). */
  readonly tags: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface SarifRecordLocation {
  /** Relative to the scan root, `/`-separated, checked with `isSafeRelativePath`. */
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn: number | undefined;
  readonly endColumn: number | undefined;
  /** True when the result had no line region and refers to the whole file (lines set to 1). */
  readonly wholeFile: boolean;
}

/** One `fail` result, resolved against its run: what scanner adapters map into findings. */
export interface SarifRecord {
  readonly runIndex: number;
  readonly resultIndex: number;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly ruleId: string;
  readonly rule: SarifRuleInfo | undefined;
  /** Resolved: the result's level, else its rule's default, else `warning`. */
  readonly level: SarifLevel;
  /** Untrusted scanner text, not yet cleaned or redacted. */
  readonly message: string;
  readonly location: SarifRecordLocation;
  /** `region.snippet.text` when the scanner included it. May contain secrets. */
  readonly snippet: string | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface SarifRunSummary {
  readonly runIndex: number;
  readonly toolName: string;
  readonly toolVersion: string;
  /** From `invocations[].executionSuccessful`; undefined when the run doesn't say. */
  readonly executionSuccessful: boolean | undefined;
  /** Number of results in the run; undefined when the run has no results list at all. */
  readonly resultCount: number | undefined;
  /** Rules that failed validation: results pointing at them keep their rule ID but lose metadata. */
  readonly malformedRules: number;
}

export interface SarifSkip {
  readonly runIndex: number;
  /** Undefined when the whole run was skipped. */
  readonly resultIndex: number | undefined;
  /** Why, without any value from the input. */
  readonly reason: string;
}

export interface SarifReadResult {
  readonly runs: readonly SarifRunSummary[];
  readonly records: readonly SarifRecord[];
  readonly skipped: readonly SarifSkip[];
  /** Results whose `kind` is not `fail` (pass, informational, ...): not findings. */
  readonly notFailures: number;
  /** Results not read because `maxResults` was reached. */
  readonly truncated: number;
}

// ---------------------------------------------------------------------------------------------
// Paths

interface ScanRoot {
  /** `/`-separated, normalised, with a trailing `/`. */
  readonly prefix: string;
  /** Windows roots compare case-insensitively and treat `\` in URIs as a separator. */
  readonly windows: boolean;
}

function parseRoot(root: string): ScanRoot {
  const windows = /^[A-Za-z]:[\\/]/u.test(root);
  if (!windows && !root.startsWith('/')) {
    throw new SarifError('readSarif: root must be an absolute path');
  }
  const normalised = posix.normalize(windows ? root.replaceAll('\\', '/') : root);
  return { prefix: normalised.endsWith('/') ? normalised : `${normalised}/`, windows };
}

type Resolved<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };
const ok = <T>(value: T): Resolved<T> => ({ ok: true, value });
const fail = <T>(reason: string): Resolved<T> => ({ ok: false, reason });

const MAX_URI_BASE_DEPTH = 8;
const hasScheme = (uri: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]+:/u.test(uri);

/** Follow `uriBaseId` through `originalUriBaseIds` and join the URIs. */
function combineUri(
  location: ArtifactLocation,
  bases: RunEnvelope['originalUriBaseIds'],
  depth = 0,
): Resolved<string> {
  const uri = location.uri ?? '';
  const baseId = location.uriBaseId;
  if (baseId === undefined || hasScheme(uri) || uri.startsWith('/')) return ok(uri);
  if (depth >= MAX_URI_BASE_DEPTH) return fail('uriBaseId chain is too deep or circular');
  const base = bases !== undefined && Object.hasOwn(bases, baseId) ? bases[baseId] : undefined;
  // An undeclared base such as %SRCROOT% means the scan root, which relative paths already use.
  if (base === undefined) return ok(uri);
  const baseUri = combineUri(base, bases, depth + 1);
  if (!baseUri.ok) return baseUri;
  if (baseUri.value === '') return ok(uri);
  return ok(baseUri.value.endsWith('/') ? `${baseUri.value}${uri}` : `${baseUri.value}/${uri}`);
}

/** Percent-decode; a raw path that merely contains `%` is kept as written. */
function decodePath(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Turn a SARIF URI into a path relative to the scan root, or refuse it. Parsing is done here
 * rather than with `fileURLToPath`, so the result is the same on Windows and Linux.
 */
function toRelativePath(uri: string, root: ScanRoot): Resolved<string> {
  let path: string;
  if (/^file:/iu.test(uri)) {
    let rest = uri.slice('file:'.length);
    if (rest.startsWith('//')) {
      const slash = rest.indexOf('/', 2);
      const host = slash === -1 ? rest.slice(2) : rest.slice(2, slash);
      if (host !== '' && host.toLowerCase() !== 'localhost') {
        return fail('file URI names a remote host');
      }
      rest = slash === -1 ? '/' : rest.slice(slash);
    }
    path = decodePath(rest);
    if (/^\/[A-Za-z]:/u.test(path)) path = path.slice(1);
  } else if (hasScheme(uri)) {
    return fail('URI scheme is not file');
  } else {
    path = decodePath(uri);
  }
  if (root.windows) path = path.replaceAll('\\', '/');

  let relative: string;
  if (path.startsWith('/') || /^[A-Za-z]:\//u.test(path)) {
    const normalised = posix.normalize(path);
    const head = normalised.slice(0, root.prefix.length);
    const inside = root.windows
      ? head.toLowerCase() === root.prefix.toLowerCase()
      : head === root.prefix;
    if (!inside) return fail('path is outside the scan root');
    relative = normalised.slice(root.prefix.length);
  } else {
    relative = posix.normalize(path);
  }
  if (relative === '..' || relative.startsWith('../')) return fail('path is outside the scan root');
  if (!isSafeRelativePath(relative)) return fail('path is not a file path inside the scan root');
  return ok(relative);
}

// ---------------------------------------------------------------------------------------------
// Results

interface RunContext {
  readonly runIndex: number;
  readonly envelope: RunEnvelope;
  readonly root: ScanRoot;
  readonly toolName: string;
  readonly toolVersion: string;
  /** Index-aligned with `tool.driver.rules`; undefined where a rule failed validation. */
  readonly rules: readonly (SarifRule | undefined)[];
  readonly rulesById: ReadonlyMap<string, SarifRule>;
}

type ResultOutcome =
  | { readonly kind: 'record'; readonly record: SarifRecord }
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'not-failure' };

const skip = (reason: string): ResultOutcome => ({ kind: 'skip', reason });

function ruleInfo(rule: SarifRule): SarifRuleInfo {
  const properties = rule.properties ?? {};
  const rawTags = properties.tags;
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  return {
    id: rule.id,
    name: rule.name,
    shortDescription: rule.shortDescription?.text,
    fullDescription: rule.fullDescription?.text,
    helpUri: rule.helpUri,
    defaultLevel: rule.defaultConfiguration?.level,
    tags,
    properties,
  };
}

/** `message.text`, else the rule's message string with `{n}` arguments filled in, else its short description. */
function resultMessage(result: SarifResult, rule: SarifRule | undefined): string {
  const { text, id, arguments: args = [] } = result.message;
  if (text !== undefined) return text;
  const strings = rule?.messageStrings;
  const template =
    id !== undefined && strings !== undefined && Object.hasOwn(strings, id)
      ? strings[id]?.text
      : undefined;
  if (template !== undefined) {
    return template.replace(/\{\{|\}\}|\{(\d+)\}/gu, (match: string, index: string | undefined) => {
      if (match === '{{') return '{';
      if (match === '}}') return '}';
      return args[Number(index)] ?? match;
    });
  }
  return rule?.shortDescription?.text ?? '';
}

function artifactLocationAt(
  ctx: RunContext,
  index: number | undefined,
): ArtifactLocation | undefined {
  if (index === undefined || index < 0) return undefined;
  const parsed = ArtifactSchema.safeParse(ctx.envelope.artifacts?.[index]);
  return parsed.success ? parsed.data.location : undefined;
}

function resolveResult(raw: unknown, resultIndex: number, ctx: RunContext): ResultOutcome {
  const parsed = SarifResultSchema.safeParse(raw);
  if (!parsed.success) return skip(`malformed result: ${describeIssues(parsed.error).join('; ')}`);
  const result = parsed.data;
  if ((result.kind ?? 'fail') !== 'fail') return { kind: 'not-failure' };

  const index = result.ruleIndex ?? result.rule?.index;
  const indexedRule = index !== undefined && index >= 0 ? ctx.rules[index] : undefined;
  const ruleId = result.ruleId ?? result.rule?.id ?? indexedRule?.id;
  if (ruleId === undefined) return skip('result names no rule');
  const rule = ctx.rulesById.get(ruleId) ?? indexedRule;

  const physical = result.locations?.find(
    (location) => location.physicalLocation?.artifactLocation !== undefined,
  )?.physicalLocation;
  const declared = physical?.artifactLocation;
  if (physical === undefined || declared === undefined) return skip('result has no file location');
  const artifactLocation =
    declared.uri === undefined ? artifactLocationAt(ctx, declared.index) : declared;
  if (artifactLocation?.uri === undefined) return skip('file location has no URI');

  const uri = combineUri(artifactLocation, ctx.envelope.originalUriBaseIds);
  if (!uri.ok) return skip(uri.reason);
  const path = toRelativePath(uri.value, ctx.root);
  if (!path.ok) return skip(path.reason);

  const region = physical.region;
  let location: SarifRecordLocation;
  if (region?.startLine === undefined) {
    location = {
      path: path.value,
      startLine: 1,
      endLine: 1,
      startColumn: undefined,
      endColumn: undefined,
      wholeFile: true,
    };
  } else {
    // Keep the finding even when the scanner reports an inconsistent end: trust the start.
    const startLine = region.startLine;
    const endLine = Math.max(region.endLine ?? startLine, startLine);
    const columnsConsistent =
      (region.endLine ?? startLine) >= startLine &&
      (endLine !== startLine ||
        region.startColumn === undefined ||
        region.endColumn === undefined ||
        region.endColumn >= region.startColumn);
    location = {
      path: path.value,
      startLine,
      endLine,
      startColumn: columnsConsistent ? region.startColumn : undefined,
      endColumn: columnsConsistent ? region.endColumn : undefined,
      wholeFile: false,
    };
  }

  return {
    kind: 'record',
    record: {
      runIndex: ctx.runIndex,
      resultIndex,
      toolName: ctx.toolName,
      toolVersion: ctx.toolVersion,
      ruleId,
      rule: rule === undefined ? undefined : ruleInfo(rule),
      level: result.level ?? rule?.defaultConfiguration?.level ?? DEFAULT_SARIF_LEVEL,
      message: resultMessage(result, rule),
      location,
      snippet: region?.snippet?.text,
      properties: result.properties ?? {},
    },
  };
}

function executionSuccessful(invocations: readonly unknown[] | undefined): boolean | undefined {
  const flags = (invocations ?? []).flatMap((invocation) => {
    const parsed = InvocationSchema.safeParse(invocation);
    return parsed.success ? [parsed.data.executionSuccessful] : [];
  });
  return flags.length === 0 ? undefined : flags.every(Boolean);
}

/**
 * Read a SARIF 2.1.0 log produced by a scanner. Throws `SarifError` only when the text is not a
 * SARIF 2.1.0 log at all; everything below that level is skipped and counted.
 */
export function readSarif(text: string, options: ReadSarifOptions): SarifReadResult {
  const root = parseRoot(options.root);
  const maxResults = options.maxResults ?? DEFAULT_MAX_SARIF_RESULTS;

  let json: unknown;
  try {
    json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new SarifError('scanner output is not valid JSON');
  }
  const log = LogEnvelopeSchema.safeParse(json);
  if (!log.success) {
    throw new SarifError(`not a SARIF 2.1.0 log: ${describeIssues(log.error).join('; ')}`);
  }

  const runs: SarifRunSummary[] = [];
  const records: SarifRecord[] = [];
  const skipped: SarifSkip[] = [];
  let notFailures = 0;
  let truncated = 0;
  let read = 0;

  log.data.runs.forEach((rawRun, runIndex) => {
    const run = RunEnvelopeSchema.safeParse(rawRun);
    if (!run.success) {
      const reason = `malformed run: ${describeIssues(run.error).join('; ')}`;
      skipped.push({ runIndex, resultIndex: undefined, reason });
      return;
    }
    const envelope = run.data;
    const driver = envelope.tool.driver;
    const rules = (driver.rules ?? []).map((rule) => {
      const parsedRule = SarifRuleSchema.safeParse(rule);
      return parsedRule.success ? parsedRule.data : undefined;
    });
    const rulesById = new Map<string, SarifRule>();
    for (const rule of rules) {
      if (rule !== undefined && !rulesById.has(rule.id)) rulesById.set(rule.id, rule);
    }
    const ctx: RunContext = {
      runIndex,
      envelope,
      root,
      toolName: toSingleLine(driver.name, 64) || 'unknown',
      toolVersion: toSingleLine(driver.semanticVersion ?? driver.version ?? '', 64) || 'unknown',
      rules,
      rulesById,
    };
    const results = envelope.results ?? undefined;
    runs.push({
      runIndex,
      toolName: ctx.toolName,
      toolVersion: ctx.toolVersion,
      executionSuccessful: executionSuccessful(envelope.invocations),
      resultCount: results?.length,
      malformedRules: rules.filter((rule) => rule === undefined).length,
    });

    (results ?? []).forEach((rawResult, resultIndex) => {
      if (read >= maxResults) {
        truncated += 1;
        return;
      }
      read += 1;
      const outcome = resolveResult(rawResult, resultIndex, ctx);
      if (outcome.kind === 'record') records.push(outcome.record);
      else if (outcome.kind === 'skip')
        skipped.push({ runIndex, resultIndex, reason: outcome.reason });
      else notFailures += 1;
    });
  });

  return { runs, records, skipped, notFailures, truncated };
}
