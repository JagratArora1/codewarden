import { parseArgs } from 'node:util';
import { createLogger } from '@codewarden/core';
import { createDatabase, createPgAuditSink, loadDatabaseConfig } from '@codewarden/db';
import { loadGitHubAppCredentials } from '@codewarden/github-app';
import { runReactionsOnce } from './feedback-once.js';
import { createGitHub } from './github.js';
import { runOneShot } from './one-shot.js';
import { databaseReactionActivities } from './runtime.js';

/**
 * `npm run reactions:once` (D83): one reaction poll, then exit, for the hosted mode's hourly
 * `reactions.yml` run. The `pollFeedbackReactions` activity is the Temporal worker's: 👍 and 👎
 * from people with write access on codewarden's finding comments, in PRs with a `review.posted`
 * audit row from the last 14 days (at most 50 PRs), become `up` and `down` rows in
 * `finding_feedback`. It writes nothing to GitHub. Exit 0 after a poll (even one that found
 * nothing), 1 when it kept failing or the configuration is invalid. Logs counts only.
 *
 * Environment: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `DATABASE_URL` (required).
 */
const log = createLogger({ name: 'codewarden-reactions-once' });

async function main(): Promise<number> {
  parseArgs({ options: {}, strict: true, allowPositionals: false });
  const { url } = loadDatabaseConfig();
  const github = createGitHub(loadGitHubAppCredentials());
  const database = createDatabase(url, { maxConnections: 1 });
  try {
    const summary = await runReactionsOnce({
      activities: databaseReactionActivities({
        github,
        audit: createPgAuditSink(database.db),
        db: database.db,
      }),
      log,
    });
    log.info({ ...summary }, 'one-shot reaction poll finished');
    return 0;
  } finally {
    await database.close();
  }
}

process.exitCode = await runOneShot(log, 'one-shot reaction poll failed', main);
