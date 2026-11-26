// `npm run eval:import-feedback` (task 7.3, reads `.env`): exports reviewer feedback from
// Postgres (`finding_feedback`, DATABASE_URL) into unconfirmed candidate cases in
// evals/dataset/feedback/candidates.json, then marks the rows exported. A person confirms a
// candidate by filling in its `confirmation`; only then does it join the dev split and count in
// `npm run eval`. Prints counts only: never reasons, logins or the database URL.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDatabase, createPgFeedbackStore, loadDatabaseConfig } from '@codewarden/db';
import { describeIssues } from '@codewarden/core';
import { FeedbackFileSchema, type FeedbackFile } from './dataset.js';
import { importFeedback } from './feedback.js';
import { DEFAULT_DATASET_DIR } from './load-dataset.js';

const FILE = join(DEFAULT_DATASET_DIR, 'feedback', 'candidates.json');

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

async function readExisting(): Promise<FeedbackFile | undefined | 'invalid'> {
  let raw: string;
  try {
    raw = await readFile(FILE, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    print('feedback/candidates.json: cannot be read as JSON');
    return 'invalid';
  }
  const parsed = FeedbackFileSchema.safeParse(json);
  if (!parsed.success) {
    for (const issue of describeIssues(parsed.error)) print(`feedback/candidates.json: ${issue}`);
    return 'invalid';
  }
  return parsed.data;
}

async function main(): Promise<number> {
  const existing = await readExisting();
  if (existing === 'invalid') return 1;
  const database = createDatabase(loadDatabaseConfig().url, { maxConnections: 1 });
  try {
    const store = createPgFeedbackStore(database.db);
    const rows = await store.listUnexported('reply');
    const result = importFeedback(rows, existing);
    if (result.added > 0 || existing === undefined) {
      await mkdir(join(DEFAULT_DATASET_DIR, 'feedback'), { recursive: true });
      await writeFile(FILE, `${JSON.stringify(result.file, null, 2)}\n`, 'utf8');
    }
    // Only after the file is written: a failure in between is repaired by the next run.
    await store.markExported(result.exportedIds, new Date());
    const unconfirmed = result.file.candidates.filter((c) => c.confirmation === null).length;
    print(
      `${String(rows.length)} unexported feedback row(s): ${String(result.added)} new candidate(s), ` +
        `${String(result.alreadyPresent)} already present, ${String(result.skipped)} skipped. ` +
        `${String(unconfirmed)} candidate(s) wait for a person to confirm them (evals/dataset/feedback/).`,
    );
    return 0;
  } finally {
    await database.close();
  }
}

process.exitCode = await main();
