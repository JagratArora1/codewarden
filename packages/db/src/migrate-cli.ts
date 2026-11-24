import { createDatabase, loadDatabaseConfig } from './client.js';
import { MigrationError, migrate } from './migrate.js';

/**
 * `npm run db:migrate`: apply pending migrations to `DATABASE_URL` (read from `.env`). Prints
 * migration names only; never the connection URL.
 */
const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const database = createDatabase(loadDatabaseConfig().url, { maxConnections: 1 });
try {
  const result = await migrate(database.sql);
  print(`Applied: ${result.applied.join(', ') || 'none'}.`);
  print(`Already applied: ${result.alreadyApplied.join(', ') || 'none'}.`);
} catch (error) {
  const reason =
    error instanceof MigrationError
      ? error.message
      : error instanceof Error
        ? `${error.name}${'code' in error ? ` (${String(error.code)})` : ''}`
        : 'unknown error';
  print(`codewarden db:migrate failed: ${reason}`);
  process.exitCode = 1;
} finally {
  await database.close();
}
