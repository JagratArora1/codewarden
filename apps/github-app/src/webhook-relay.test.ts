import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import { loadReceiverPort } from './config.js';
import { hideChannel, loadForwarderConfig } from './webhook-relay.js';

const CHANNEL = 'https://smee.io/AbCdEf0123456789';

describe('loadForwarderConfig', () => {
  it('relays from the smee.io channel to the loopback receiver route', () => {
    expect(loadForwarderConfig({ CODEWARDEN_WEBHOOK_PROXY_URL: CHANNEL })).toEqual({
      source: CHANNEL,
      target: 'http://127.0.0.1:3000/webhooks',
    });
    expect(
      loadForwarderConfig({ CODEWARDEN_WEBHOOK_PROXY_URL: CHANNEL, PORT: '8080' }).target,
    ).toBe('http://127.0.0.1:8080/webhooks');
  });

  it('accepts only a smee.io channel URL and never echoes the value', () => {
    for (const value of [
      'http://smee.io/AbCdEf0123456789', // not https
      'https://smee.io.attacker.example/AbCdEf0123456789',
      'https://smee.io/AbCdEf0123456789/extra',
      'https://smee.io/new',
      'https://example.com/AbCdEf0123456789',
    ]) {
      try {
        loadForwarderConfig({ CODEWARDEN_WEBHOOK_PROXY_URL: value });
        expect.unreachable(`expected a ConfigError for ${value}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect(String(error)).toContain('CODEWARDEN_WEBHOOK_PROXY_URL');
        expect(String(error)).not.toContain(value);
      }
    }
    expect(() => loadForwarderConfig({})).toThrow(ConfigError);
  });
});

describe('hideChannel', () => {
  it('removes the channel URL from log strings and errors', () => {
    expect(hideChannel(CHANNEL, `Connected to ${CHANNEL}`)).toBe('Connected to <smee channel>');
    expect(hideChannel(CHANNEL, new Error(`fetch ${CHANNEL} failed`))).toBe(
      'fetch <smee channel> failed',
    );
    expect(hideChannel(CHANNEL, 42)).toBe(42);
  });
});

describe('loadReceiverPort', () => {
  it('defaults to 3000 and validates PORT', () => {
    expect(loadReceiverPort({})).toBe(3000);
    expect(loadReceiverPort({ PORT: '8080' })).toBe(8080);
    expect(() => loadReceiverPort({ PORT: '70000' })).toThrow(ConfigError);
  });
});
