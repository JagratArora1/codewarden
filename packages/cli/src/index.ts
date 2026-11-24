export { loadCliConfig, type CliConfig } from './config.js';
export {
  EXIT_CODES,
  FAIL_ON_LEVELS,
  OUTPUT_FORMATS,
  type FailOn,
  type OutputFormat,
  type ScanHandler,
  type ScanOptions,
} from './options.js';
export { buildProgram, type ProgramDeps } from './program.js';
export { escapeTerminal, renderJson, renderReport, renderSarif, renderText } from './render.js';
export {
  createScanHandler,
  defaultRunner,
  exitCodeFor,
  MAX_DIFF_FILE_BYTES,
  type ScanHandlerDeps,
} from './scan.js';
