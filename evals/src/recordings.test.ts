import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildOpenAITriageParams,
  buildTriageParams,
  buildTriagePrompt,
  type OpenAIApiResponse,
} from '@codewarden/core';
import {
  createRecordingStore,
  MissingRecordingError,
  openAIRequestKey,
  recordingCreateResponse,
  replayingCreateResponse,
  requestKey,
} from './recordings.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'codewarden-openai-recordings-'));
  dirs.push(dir);
  return dir;
};

const prompt = buildTriagePrompt('<untrusted_pr_context>\nx\n</untrusted_pr_context>', 'finding');
const params = buildOpenAITriageParams(prompt, { model: 'gpt-6-luna', effort: 'high' });

const response: OpenAIApiResponse = {
  id: 'resp_1',
  model: 'gpt-6-luna',
  status: 'completed',
  incomplete_details: null,
  output: [
    { type: 'reasoning', summary: ['REASONING-TEXT'] } as { type: string },
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'output_text', text: '{}', annotations: [] }],
    } as { type: string },
  ],
  usage: {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
    output_tokens: 5,
  },
};

describe('OpenAI recordings (D77)', () => {
  it('keys OpenAI requests in their own namespace, apart from Claude keys', () => {
    expect(openAIRequestKey(params)).not.toBe(requestKey(params));
    const claude = buildTriageParams(prompt, { model: 'claude-opus-5-5', effort: 'high' });
    expect(openAIRequestKey(claude)).not.toBe(requestKey(claude));
    expect(openAIRequestKey(params)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('records only what triage reads and replays it under the same key', async () => {
    const dir = tempDir();
    const store = createRecordingStore(dir);
    await recordingCreateResponse(store, () => Promise.resolve(response))(params);
    const file = readFileSync(join(dir, `${openAIRequestKey(params)}.json`), 'utf8');
    expect(JSON.parse(file)).toMatchObject({ provider: 'openai', model: 'gpt-6-luna' });
    expect(file).not.toContain('REASONING-TEXT');
    expect(file).not.toContain('annotations');
    const replayed = await replayingCreateResponse(store)(params);
    expect(replayed).toEqual({
      id: 'resp_1',
      model: 'gpt-6-luna',
      status: 'completed',
      incomplete_details: null,
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
      usage: response.usage,
    });
    // A Claude replay never reads an OpenAI recording.
    expect(await store.read(requestKey(params))).toBeUndefined();
  });

  it('fails a replay with no recording', async () => {
    await expect(replayingCreateResponse(createRecordingStore(tempDir()))(params)).rejects.toThrow(
      MissingRecordingError,
    );
  });
});
