import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FindingSchema, type ApiMessage, type CreateMessage } from '@codewarden/core';
import type { EvalCase } from './dataset.js';
import {
  canonicalJson,
  createRecordingStore,
  MissingRecordingError,
  recordingCreate,
  replayingCreate,
  requestKey,
} from './recordings.js';
import { runEval } from './runner.js';

const verdict = (kind: 'true_positive' | 'false_positive'): string =>
  JSON.stringify({
    verdict: kind,
    severity: kind === 'true_positive' ? 'high' : 'info',
    exploitability: kind === 'true_positive' ? 'exploitable' : 'not_exploitable',
    confidence: 'high',
    reasoning: 'Test verdict.',
    attackScenario: null,
    fix: null,
  });

function fakeModel(kind: 'true_positive' | 'false_positive', calls: { n: number }): CreateMessage {
  return (params) => {
    calls.n += 1;
    const reply: ApiMessage = {
      id: `msg_${String(calls.n)}`,
      model: params.model,
      stop_reason: 'end_turn',
      stop_details: null,
      content: [{ type: 'text', text: verdict(kind) } as { type: string }],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: null,
      },
    };
    return Promise.resolve(reply);
  };
}

/** A dataset directory with one diff whose finding is labelled a real vulnerability. */
function diffCase(): { datasetDir: string; evalCase: EvalCase } {
  const datasetDir = mkdtempSync(join(tmpdir(), 'codewarden-eval-run-'));
  const tree = join(datasetDir, 'diffs', 'demo', 'tree', 'src');
  mkdirSync(tree, { recursive: true });
  const code = "const q = 'SELECT * FROM t WHERE id = ' + req.query.id;\ndb.query(q);\n";
  writeFileSync(join(tree, 'a.js'), code);
  writeFileSync(
    join(datasetDir, 'diffs', 'demo', 'change.diff'),
    'diff --git a/src/a.js b/src/a.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/a.js\n@@ -0,0 +1,2 @@\n+' +
      code.trimEnd().split('\n').join('\n+') +
      '\n',
  );
  const finding = FindingSchema.parse({
    id: '3'.repeat(32),
    category: 'sast',
    tool: 'semgrep',
    ruleId: 'codewarden.javascript.sql-injection',
    title: 'SQL built from request input',
    message: 'Request input reaches a SQL query.',
    scannerSeverity: 'high',
    location: { path: 'src/a.js', startLine: 2, endLine: 2 },
    cwe: [],
    owasp: [],
    inDiff: true,
    provenance: { runIndex: 0, resultIndex: 0, scannerVersion: '1.184.0' },
  });
  const evalCase: EvalCase = {
    id: 'diff-demo:333',
    source: { kind: 'diff', file: 'diffs/demo/change.diff', root: 'diffs/demo/tree' },
    finding,
    label: {
      isRealVulnerability: true,
      expectedSeverity: 'high',
      notes: 'Request input reaches the query.',
      labelledBy: 'Test Person',
      labelledAt: '2026-11-25',
    },
    tags: [],
    split: 'dev',
  };
  return { datasetDir, evalCase };
}

describe('recordings', () => {
  it('keys requests by content, not key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(requestKey({ a: 1, b: 2 })).toBe(requestKey({ b: 2, a: 1 }));
    expect(requestKey({ a: 1 })).not.toBe(requestKey({ a: 2 }));
  });

  it('fails replay on a missing recording', async () => {
    const store = createRecordingStore(mkdtempSync(join(tmpdir(), 'codewarden-recordings-')));
    await expect(replayingCreate(store)({ model: 'x' } as never)).rejects.toBeInstanceOf(
      MissingRecordingError,
    );
  });
});

describe('runEval', { timeout: 30_000 }, () => {
  const base = { model: 'claude-opus-5-5', effort: 'high' as const, sourcesRoot: tmpdir() };

  it('scores a dismissed real vulnerability as a miss', async () => {
    const { datasetDir, evalCase } = diffCase();
    const run = await runEval({
      ...base,
      cases: [evalCase],
      datasetDir,
      create: fakeModel('false_positive', { n: 0 }),
    });
    expect(run.results).toEqual([
      expect.objectContaining({
        id: 'diff-demo:333',
        actual: true,
        predicted: false,
        status: 'triaged',
      }),
    ]);
    expect(run.overall).toEqual({ precision: null, recall: 0, f1: null, support: 1 });
    expect(run.calls).toBe(1);
  });

  it('replays a recorded run exactly, without calling the model', async () => {
    const { datasetDir, evalCase } = diffCase();
    const store = createRecordingStore(mkdtempSync(join(tmpdir(), 'codewarden-recordings-')));
    const live = { n: 0 };
    const recorded = await runEval({
      ...base,
      cases: [evalCase],
      datasetDir,
      create: recordingCreate(store, fakeModel('true_positive', live)),
    });
    expect(live.n).toBe(1);
    const replayed = await runEval({
      ...base,
      cases: [evalCase],
      datasetDir,
      create: replayingCreate(store),
    });
    expect(live.n).toBe(1);
    expect(replayed.overall).toEqual(recorded.overall);
    expect(replayed.overall).toEqual({ precision: 1, recall: 1, f1: 1, support: 1 });
  });
});
