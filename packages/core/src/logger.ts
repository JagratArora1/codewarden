import { pino, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.js';

/**
 * Object paths that pino replaces before a log line is written.
 * Defence in depth: code should not log secrets at all, but if it does, they are censored.
 */
export const REDACTED_LOG_PATHS: readonly string[] = [
  'apiKey',
  '*.apiKey',
  'authorization',
  '*.authorization',
  'headers.authorization',
  '*.headers.authorization',
  'privateKey',
  '*.privateKey',
  'webhookSecret',
  '*.webhookSecret',
  'secret',
  '*.secret',
  'token',
  '*.token',
];

export interface LoggerOptions {
  readonly name?: string;
  readonly level?: LogLevel;
  /** Override the output stream (tests). Defaults to stdout. */
  readonly destination?: DestinationStream;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const config = {
    name: options.name ?? 'codewarden',
    level: options.level ?? 'info',
    redact: { paths: [...REDACTED_LOG_PATHS], censor: '[REDACTED]' },
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}
