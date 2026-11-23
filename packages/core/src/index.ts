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
