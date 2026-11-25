// `npm run osv-db:refresh -- <dir> [ecosystem ...]`: download or refresh the OSV offline database
// that the Docker sandbox mounts read-only at /osv-db (D43). Runs outside the sandbox, with
// network access. Without ecosystems, it fetches DEFAULT_OSV_ECOSYSTEMS (about 320 MB).
import { resolve } from 'node:path';
import { DEFAULT_OSV_ECOSYSTEMS, refreshOsvDatabase } from '../scanners/osv-database.js';

const [dir, ...ecosystems] = process.argv.slice(2);
if (dir === undefined || dir === '') {
  process.stderr.write('usage: npm run osv-db:refresh -- <dir> [ecosystem ...]\n');
  process.exit(2);
}
const results = await refreshOsvDatabase({
  dir: resolve(dir),
  ecosystems: ecosystems.length > 0 ? ecosystems : DEFAULT_OSV_ECOSYSTEMS,
});
for (const { ecosystem, status, bytes } of results) {
  process.stdout.write(`${ecosystem}: ${status} (${String(bytes)} bytes)\n`);
}
