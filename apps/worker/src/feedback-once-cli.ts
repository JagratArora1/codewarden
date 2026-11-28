import { parseArgs } from 'node:util';
import { createLogger } from '@codewarden/core';
import {
  createDatabase,
  createPgAuditSink,
  createPgFeedbackStore,
  loadDatabaseConfig,
} from '@codewarden/db';
import { loadGitHubAppCredentials } from '@codewarden/github-app';
import { createFeedbackActivities } from './feedback.js';
import { feedbackLogIds, parseFeedbackOnceRequest, runFeedbackOnce } from './feedback-once.js';
import { createGitHub } from './github.js';
import { readRequestSource, runOneShot } from './one-shot.js';

/**
 * `npm run feedback:once -- --request-json <file|-> [--validate-only]` (D83): records one
 * `/codewarden fp|tp <reason>` reply and exits, for the hosted mode's `feedback.yml` run. The
 * `recordFeedback` activity is the Temporal worker's: the parent must be the App's finding comment
 * and the user must have write access (otherwise the rejection is audited and nothing is
 * answered); then the verdict is stored, the reply gets a +1 reaction and both are audited.
 *
 * Exit 0 for every outcome the activity returns (`recorded`, `duplicate`, `not-permitted`,
 * `not-a-finding-comment`); 1 when GitHub or Postgres kept failing, or the request or
 * configuration is invalid. `--validate-only` checks the request and exits, needing no
 * environment. Logs IDs and the outcome only, never the login or the reason.
 *
 * Environment: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `DATABASE_URL` (required: verdicts
 * are stored in Postgres).
 */
const log = createLogger({ name: 'codewarden-feedback-once' });

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { 'request-json': { type: 'string' }, 'validate-only': { type: 'boolean' } },
    strict: true,
    allowPositionals: false,
  });
  const source = values['request-json'];
  if (source === undefined || source === '') {
    log.error('usage: npm run feedback:once -- --request-json <file|-> [--validate-only]');
    return 1;
  }
  const request = parseFeedbackOnceRequest(await readRequestSource(source));
  const ids = feedbackLogIds(request);
  if (values['validate-only'] === true) {
    log.info(ids, 'feedback request valid');
    return 0;
  }
  const { url } = loadDatabaseConfig();
  const github = createGitHub(loadGitHubAppCredentials());
  const database = createDatabase(url, { maxConnections: 1 });
  try {
    const outcome = await runFeedbackOnce(request, {
      activities: createFeedbackActivities({
        github,
        audit: createPgAuditSink(database.db),
        store: createPgFeedbackStore(database.db),
      }),
      log,
    });
    log.info({ ...ids, signal: request.signal, outcome }, 'one-shot feedback finished');
    return 0;
  } finally {
    await database.close();
  }
}

process.exitCode = await runOneShot(log, 'one-shot feedback failed', main);
