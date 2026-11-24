/** Package version, kept in step with package.json by hand until release tooling lands (M8). */
export const VERSION = '0.0.0';

export { ConfigError, parseEnv, type Env } from './env.js';
export {
  DEFAULT_FAST_MODEL,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_TRIAGE_MODEL,
  EFFORT_LEVELS,
  LOG_LEVELS,
  loadCoreConfig,
  type CoreConfig,
  type Effort,
  type LogLevel,
} from './config.js';
export { createLogger, REDACTED_LOG_PATHS, type LoggerOptions } from './logger.js';
export {
  compareSeverity,
  DEFAULT_SARIF_LEVEL,
  isSeverityAtLeast,
  SEVERITIES,
  SEVERITY_MAPPING,
  severityFromCvssScore,
  severityFromGhsa,
  severityFromSarifLevel,
  severityFromSemgrep,
  SeveritySchema,
  type SarifLevel,
  type Severity,
} from './severity.js';
export {
  buildFindings,
  CATEGORY_TOOLS,
  computeFingerprint,
  CweIdSchema,
  DependencyInfoSchema,
  FINDING_CATEGORIES,
  FINDING_ID_PATTERN,
  FINDING_LIMITS,
  FindingLocationSchema,
  FindingProvenanceSchema,
  FindingSchema,
  FINGERPRINT_SCHEME,
  isSafeRelativePath,
  normaliseSnippet,
  OwaspIdSchema,
  parseCweId,
  parseOwaspId,
  SCANNER_TOOLS,
  SecretInfoSchema,
  type BuildFindingsResult,
  type DependencyInfo,
  type Finding,
  type FindingCategory,
  type FindingDraft,
  type FindingLocation,
  type FindingProvenance,
  type FingerprintInput,
  type RejectedDraft,
  type ScannerTool,
  type SecretInfo,
} from './finding.js';
export { describeIssues } from './issues.js';
export {
  DEFAULT_MAX_SARIF_RESULTS,
  readSarif,
  SARIF_KINDS,
  SARIF_LEVELS,
  SarifArtifactLocationSchema,
  SarifError,
  SarifLocationSchema,
  SarifLogSchema,
  SarifRegionSchema,
  SarifResultSchema,
  SarifRuleSchema,
  SarifRunSchema,
  type ReadSarifOptions,
  type SarifReadResult,
  type SarifRecord,
  type SarifRecordLocation,
  type SarifResult,
  type SarifRule,
  type SarifRuleInfo,
  type SarifRunSummary,
  type SarifSkip,
} from './sarif.js';
export {
  hasUnsafeChars,
  stripUnsafeChars,
  toPlainText,
  toSingleLine,
  truncate,
  UNSAFE_CODE_POINT_RANGES,
} from './text.js';
export {
  parseSemgrepSarif,
  SEMGREP_ENV,
  SEMGREP_RULES_DIR,
  semgrepCommand,
  type ParseSemgrepOptions,
  type SemgrepCommandOptions,
} from './scanners/semgrep.js';
export {
  findingsFromSarif,
  firstSentence,
  type SarifFindingsOptions,
} from './scanners/sarif-findings.js';
export {
  ScannerConfigError,
  ScannerOutputError,
  type ScannerCommand,
  type ScannerOutput,
} from './scanners/types.js';
export {
  GITLEAKS_CONFIG_FILE,
  gitleaksCommand,
  parseGitleaksSarif,
  type DetectedSecret,
  type GitleaksCommandOptions,
  type GitleaksOutput,
  type ParseGitleaksOptions,
} from './scanners/gitleaks.js';
export {
  createRedactor,
  DETECTORS,
  redactText,
  SECRET_DIGEST_LENGTH,
  SECRET_DIGEST_SCHEME,
  secretDigest,
  secretMarker,
  shannonEntropy,
  type KnownSecret,
  type RedactionResult,
} from './redaction.js';
export {
  OSV_DEFAULT_SEVERITY,
  OSV_SCANNER_CONFIG_FILE,
  osvScannerCommand,
  parseOsvScannerJson,
  type OsvScannerCommandOptions,
  type ParseOsvScannerOptions,
} from './scanners/osv-scanner.js';
export { parseScanRoot, toScanRelativePath, type Resolved, type ScanRoot } from './scan-path.js';
export {
  parseVersion,
  RUN_FAILURE_REASONS,
  ScannerRunError,
  VERSION_ARGS,
  type RunFailureReason,
  type ScannerRunner,
  type ScannerRunOptions,
  type ScannerRunResult,
} from './scanners/runner.js';
export {
  ALLOWED_ENV_VARS,
  createLocalRunner,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_STDERR_TAIL_BYTES,
  DEFAULT_TIMEOUT_MS,
  minimalEnv,
  type LocalRunnerOptions,
  type ScannerBinary,
} from './scanners/local-runner.js';
export {
  DIFF_FILE_STATUSES,
  isInDiff,
  markInDiff,
  parseUnifiedDiff,
  type DiffFile,
  type DiffFileStatus,
  type Hunk,
  type LineRange,
  type ParsedDiff,
} from './diff.js';
export {
  compareFindings,
  redactFinding,
  scanDirectory,
  type ScannerSummary,
  type ScanOptions,
  type ScanReport,
} from './pipeline.js';
export {
  applyTriagePolicy,
  CONFIDENCE_LEVELS,
  EXPLOITABILITY,
  isUndismissable,
  patchProblem,
  TriageVerdictWireSchema,
  VERDICT_LIMITS,
  VERDICTS,
  type Confidence,
  type Exploitability,
  type TriageOutcome,
  type TriageVerdict,
  type TriageVerdictWire,
  type VerdictKind,
} from './triage/verdict.js';
