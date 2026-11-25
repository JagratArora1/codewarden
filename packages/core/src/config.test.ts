import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_TRIAGE_MODEL, loadCoreConfig } from './index.js';

describe('loadCoreConfig', () => {
  it('defaults triage to the most capable Opus model at high effort', () => {
    const config = loadCoreConfig({});
    expect(config.triage.model).toBe(DEFAULT_TRIAGE_MODEL);
    expect(config.triage.model).toBe('claude-opus-5-5');
    expect(config.triage.effort).toBe('high');
    expect(config.triage.fastModel).toBe('claude-haiku-5-5');
    expect(config.triage.judgeModel).toBe('claude-sonnet-5-5');
    expect(config.limits).toEqual({
      maxFindingsPerPr: 50,
      maxCostUsdPerPr: 1,
      dailyBudgetUsd: 5,
      reviewsPerHour: 30,
    });
    expect(config.logLevel).toBe('info');
  });

  it('lets the eval harness swap models and effort through the environment', () => {
    const config = loadCoreConfig({
      CODEWARDEN_TRIAGE_MODEL: 'claude-sonnet-5-5',
      CODEWARDEN_TRIAGE_EFFORT: 'low',
      CODEWARDEN_MAX_FINDINGS_PER_PR: '25',
      CODEWARDEN_MAX_COST_USD_PER_PR: '0.5',
    });
    expect(config.triage.model).toBe('claude-sonnet-5-5');
    expect(config.triage.effort).toBe('low');
    expect(config.limits).toMatchObject({ maxFindingsPerPr: 25, maxCostUsdPerPr: 0.5 });
  });

  it('treats empty strings as unset so a blank .env line falls back to the default', () => {
    expect(loadCoreConfig({ CODEWARDEN_TRIAGE_MODEL: '' }).triage.model).toBe('claude-opus-5-5');
  });

  it('rejects non-Claude model IDs and unknown effort levels with every problem listed', () => {
    const attempt = () =>
      loadCoreConfig({ CODEWARDEN_TRIAGE_MODEL: 'gpt-4o', CODEWARDEN_TRIAGE_EFFORT: 'extreme' });
    expect(attempt).toThrow(ConfigError);
    try {
      attempt();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issues = (error as ConfigError).issues;
      expect(issues).toHaveLength(2);
      expect(issues.join('\n')).toMatch(/CODEWARDEN_TRIAGE_MODEL/);
      expect(issues.join('\n')).toMatch(/CODEWARDEN_TRIAGE_EFFORT/);
    }
  });

  it('rejects limits that would disable the cost guard', () => {
    expect(() => loadCoreConfig({ CODEWARDEN_MAX_COST_USD_PER_PR: '0' })).toThrow(ConfigError);
    expect(() => loadCoreConfig({ CODEWARDEN_MAX_FINDINGS_PER_PR: '-1' })).toThrow(ConfigError);
  });
});
