import { describe, expect, it } from 'vitest';
import { MAX_FEEDBACK_REASON, parseFeedbackCommand } from './feedback-request.js';

describe('parseFeedbackCommand', () => {
  it('reads fp and tp with a reason, with or without a colon', () => {
    expect(parseFeedbackCommand('/codewarden fp: input is a constant')).toEqual({
      kind: 'command',
      command: { signal: 'fp', reason: 'input is a constant' },
    });
    expect(parseFeedbackCommand('  /codewarden tp user input\n reaches the\tquery  ')).toEqual({
      kind: 'command',
      command: { signal: 'tp', reason: 'user input reaches the query' },
    });
  });

  it('tells other comments from malformed commands', () => {
    expect(parseFeedbackCommand('thanks!')).toEqual({ kind: 'not-a-command' });
    expect(parseFeedbackCommand('/codewardenfp x')).toEqual({ kind: 'not-a-command' });
    for (const body of [
      '/codewarden',
      '/codewarden fp',
      '/codewarden fp:   ',
      '/codewarden FP reason',
      '/codewarden fpx reason',
      '/codewarden dismiss reason',
      `/codewarden fp ${'a'.repeat(MAX_FEEDBACK_REASON + 1)}`,
      `/codewarden fp ${'a'.repeat(3000)}`,
    ]) {
      expect(parseFeedbackCommand(body), body.slice(0, 30)).toEqual({ kind: 'invalid' });
    }
  });

  it('accepts a reason at the length cap and drops control characters', () => {
    const reason = 'b'.repeat(MAX_FEEDBACK_REASON);
    expect(parseFeedbackCommand(`/codewarden tp ${reason}`)).toEqual({
      kind: 'command',
      command: { signal: 'tp', reason },
    });
    expect(parseFeedbackCommand('/codewarden fp a\u0007b')).toEqual({
      kind: 'command',
      command: { signal: 'fp', reason: 'a b' },
    });
  });

  it('redacts secrets in the reason', () => {
    // Assembled at runtime so secret scanners stay quiet (CLAUDE.md).
    const token = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
    const parsed = parseFeedbackCommand(`/codewarden tp the token ${token} is live`);
    expect(parsed.kind).toBe('command');
    expect(JSON.stringify(parsed)).not.toContain(token);
    expect(JSON.stringify(parsed)).toContain('[REDACTED:');
  });
});
