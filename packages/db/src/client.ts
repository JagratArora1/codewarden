import { z } from 'zod';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import { parseEnv, type Env } from '@codewarden/core';
import { TABLES } from './schema.js';

const databaseEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .regex(/^postgres(?:ql)?:\/\/\S+$/u, 'must be a postgres:// or postgresql:// connection URL'),
});

export interface DatabaseConfig {
  /** Holds the password: never log it. */
  readonly url: string;
}

/** Errors name `DATABASE_URL`, never its value. */
export function loadDatabaseConfig(env: Env = process.env): DatabaseConfig {
  return { url: parseEnv(databaseEnvSchema, env).DATABASE_URL };
}

export type Db = PostgresJsDatabase<typeof TABLES>;

export interface Database {
  /** The raw driver, for migrations and SQL Drizzle can't express. */
  readonly sql: Sql;
  readonly db: Db;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  /** Pool size. Default 5; use 1 in serverless functions and one-off scripts. */
  readonly maxConnections?: number;
}

export function createDatabase(url: string, options: DatabaseOptions = {}): Database {
  const sql = postgres(url, {
    max: options.maxConnections ?? 5,
    idle_timeout: 20,
    connect_timeout: 10,
    // postgres.js prints server notices with console.log by default.
    onnotice: () => undefined,
  });
  return {
    sql,
    db: drizzle(sql, { schema: TABLES }),
    close: () => sql.end({ timeout: 5 }),
  };
}
