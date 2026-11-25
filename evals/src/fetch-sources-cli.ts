// `npm run eval:fetch`: shallow-fetch every pinned source in evals/dataset/sources.json into
// .codewarden/eval-sources/<id> (task 3.2). Network access; the code is never installed or run.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SourcesFileSchema } from './dataset.js';
import { fetchSource } from './fetch-sources.js';
import { DEFAULT_DATASET_DIR } from './load-dataset.js';

const root = resolve('.codewarden', 'eval-sources');
const sources = SourcesFileSchema.parse(
  JSON.parse(await readFile(join(DEFAULT_DATASET_DIR, 'sources.json'), 'utf8')),
);
for (const source of sources.sources) {
  const result = await fetchSource(source, { root });
  process.stdout.write(
    `${result.id}: ${result.status} at ${source.commit.slice(0, 12)}` +
      (result.strippedLines > 0
        ? `, ${String(result.strippedLines)} marker comment(s) removed`
        : '') +
      '\n',
  );
}
