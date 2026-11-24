import { describe, expect, it } from 'vitest';
import {
  buildFindings,
  computeFingerprint,
  createRedactor,
  normaliseSnippet,
  redactText,
  secretMarker,
  shannonEntropy,
  type FindingDraft,
} from './index.js';

// Every fake secret is assembled at runtime so that secret scanners (codewarden's own included)
// stay quiet on this file. None of them has ever been a real credential.
const join = (...parts: string[]): string => parts.join('');
const body = (length: number, seed = 7): string => {
  const alphabet = 'Zq9Kx2Lm4Np6Rt8Vw3Yb5Dc7Fh1Gj0Hs';
  return Array.from({ length }, (_, i) => alphabet.charAt((i * seed + 3) % alphabet.length)).join(
    '',
  );
};
const FAKE = {
  pem: join(
    '-----BEGIN ',
    'RSA PRIVATE KEY-----\n',
    `${body(64)}\n${body(64, 11)}\n${body(20, 13)}\n`,
    '-----END ',
    'RSA PRIVATE KEY-----',
  ),
  awsKeyId: join('AK', 'IA', 'Q3EGRA7WQXYZ2H5M'),
  githubPat: join('gh', 'p_', body(36)),
  githubFineGrained: join('github', '_pat_', body(22), '_', body(59, 5)),
  githubServer: join('gh', 's_', body(36, 11)),
  anthropic: join('sk-', 'ant-', 'api03-', body(80, 13)),
  jwt: join('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'ey', 'JzdWIiOiJ1c2VyLTQyIn0', '.', body(43, 5)),
  dbPassword: join('S3cr', 'etPa55', 'Xq9Lm'),
  apiKey: join('Zx9', 'Kq2Lm4Np6Rt8'),
  envSecret: join('8f2kD', '9qLx4mN7pR2tV5wY'),
};

describe('redactText: generic detectors', () => {
  it.each([
    ['a PEM private key block', `const key = \`${FAKE.pem}\`;`, FAKE.pem, 'private-key'],
    [
      'an AWS access key ID',
      `aws_access_key_id = ${FAKE.awsKeyId}`,
      FAKE.awsKeyId,
      'aws-access-key-id',
    ],
    ['a classic GitHub token', `token: ${FAKE.githubPat}`, FAKE.githubPat, 'github-token'],
    [
      'a fine-grained GitHub token',
      `GH=${FAKE.githubFineGrained}`,
      FAKE.githubFineGrained,
      'github-token',
    ],
    ['a GitHub server token', `auth ${FAKE.githubServer} here`, FAKE.githubServer, 'github-token'],
    [
      'an Anthropic key',
      `new Anthropic({ apiKey: process.env.KEY ?? '${FAKE.anthropic}' })`,
      FAKE.anthropic,
      'anthropic-api-key',
    ],
    ['a JWT', `Authorization: Bearer ${FAKE.jwt}`, FAKE.jwt, 'jwt'],
  ])('removes %s', (_name, text, secret, rule) => {
    const result = redactText(text);
    expect(result.text).not.toContain(secret);
    expect(result.text).toContain(secretMarker(rule, secret));
    expect(result.rules).toContain(rule);
  });

  it('removes only the password from a connection string', () => {
    const result = redactText(
      `DATABASE_URL=postgres://app:${FAKE.dbPassword}@db.internal:5432/main`,
    );
    expect(result.text).toBe(
      `DATABASE_URL=postgres://app:${secretMarker('connection-string-password', FAKE.dbPassword)}@db.internal:5432/main`,
    );
  });

  it('removes high-entropy literals assigned to secret-looking names', () => {
    for (const text of [
      `const apiKey = "${FAKE.apiKey}";`,
      `{ "client_secret": "${FAKE.apiKey}" }`,
      `password: '${FAKE.apiKey}'`,
      `$config['auth_key'] => "${FAKE.apiKey}"`,
    ]) {
      const result = redactText(text);
      expect(result.text).not.toContain(FAKE.apiKey);
      expect(result.rules).toEqual(['secret-assignment']);
    }
  });

  it('removes .env style secrets', () => {
    const result = redactText(
      `NODE_ENV=production\nexport STRIPE_SECRET_KEY=${FAKE.envSecret}\nPORT=3000\n`,
    );
    expect(result.text).toBe(
      `NODE_ENV=production\nexport STRIPE_SECRET_KEY=${secretMarker('secret-assignment', FAKE.envSecret)}\nPORT=3000\n`,
    );
  });

  it('removes a PEM key cut off before its END line, as a code window might', () => {
    const cut = FAKE.pem.slice(0, FAKE.pem.indexOf('-----END'));
    const result = redactText(cut);
    expect(result.text).not.toContain(body(64));
    expect(result.text).not.toContain(body(64, 11));
    const long = redactText(`${cut}\n${'const x = 1;\n'.repeat(3000)}`);
    expect(long.text).not.toContain(body(64));
  });

  it('keeps code a triage model needs to read', () => {
    const code = [
      'const password = req.body.password;',
      "const token = 'changeme';",
      'const sql = "SELECT * FROM users WHERE id = " + id;',
      'fetch("https://example.com/api/v1/users@latest");',
      'const tokenizer = getTokenizer();',
      'git@github.com:owner/repo.git',
      'const hash = "aaaaaaaaaaaaaaaaaaaaaaaa";',
    ].join('\n');
    expect(redactText(code)).toEqual({ text: code, count: 0, rules: [] });
  });
});

describe('redactText: known secrets from a secret scanner', () => {
  it('replaces every occurrence with the scanner rule’s marker', () => {
    const value = body(24, 17);
    const result = redactText(`a=${value}; b="${value}"`, [{ ruleId: 'generic-api-key', value }]);
    const marker = secretMarker('generic-api-key', value);
    expect(result.text).toBe(`a=${marker}; b="${marker}"`);
    expect(result.count).toBe(2);
  });

  it('replaces longer values first, so an overlapping shorter one leaves no fragment', () => {
    const short = body(10, 5);
    const long = `${short}${body(10, 11)}`;
    const result = redactText(`${long} ${short}`, [
      { ruleId: 'short', value: short },
      { ruleId: 'long', value: long },
    ]);
    expect(result.text).toBe(`${secretMarker('long', long)} ${secretMarker('short', short)}`);
  });

  it('ignores values too short to replace safely', () => {
    expect(redactText('a b c', [{ ruleId: 'x', value: 'b' }]).text).toBe('a b c');
  });

  it('binds the known secrets once in createRedactor', () => {
    const value = body(20, 19);
    const redact = createRedactor([{ ruleId: 'github-pat', value }]);
    expect(redact(`x ${value}`).text).toBe(`x ${secretMarker('github-pat', value)}`);
  });
});

describe('redactText: properties', () => {
  const everything = [
    FAKE.pem,
    `id=${FAKE.awsKeyId}`,
    FAKE.githubPat,
    FAKE.anthropic,
    FAKE.jwt,
    `mysql://root:${FAKE.dbPassword}@localhost/db`,
    `const secret = "${FAKE.apiKey}";`,
    `API_TOKEN=${FAKE.envSecret}`,
  ].join('\n');

  it('is idempotent', () => {
    const once = redactText(everything).text;
    expect(redactText(once)).toEqual({ text: once, count: 0, rules: [] });
  });

  it('leaves no fake secret behind and reports what fired', () => {
    const result = redactText(everything);
    for (const secret of Object.values(FAKE)) expect(result.text).not.toContain(secret);
    expect(result.count).toBe(8);
    expect(result.rules).toEqual([
      'anthropic-api-key',
      'aws-access-key-id',
      'connection-string-password',
      'github-token',
      'jwt',
      'private-key',
      'secret-assignment',
    ]);
  });

  it('stays fast on hostile input (no catastrophic backtracking)', () => {
    const inputs = [
      join('-----BEGIN ', 'PRIVATE KEY-----').repeat(2000),
      'a:'.repeat(100_000),
      `postgres://${'u'.repeat(50_000)}`,
      `password = "${'x'.repeat(100_000)}`,
      `${'eyJ'.repeat(30_000)}.`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactText(input);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it('measures entropy in bits per character', () => {
    expect(shannonEntropy('aaaa')).toBe(0);
    expect(shannonEntropy('abcd')).toBe(2);
  });
});

describe('buildFindings redacts what it stores', () => {
  const snippet = `headers.Authorization = 'token ${FAKE.githubPat}';`;
  const draft: FindingDraft = {
    tool: 'semgrep',
    category: 'sast',
    ruleId: 'js.hardcoded-credential',
    title: `Hard-coded token ${FAKE.githubPat}`,
    message: `Found ${FAKE.githubPat} in an Authorization header.`,
    scannerSeverity: 'high',
    location: { path: 'src/client.js', startLine: 3, endLine: 3 },
    snippet,
    provenance: { runIndex: 0, resultIndex: 0, scannerVersion: '1.184.0' },
  };

  it('keeps no detectable secret in the title or message', () => {
    const [finding] = buildFindings([draft]).findings;
    expect(JSON.stringify(finding)).not.toContain(FAKE.githubPat);
    expect(finding?.message).toContain(secretMarker('github-token', FAKE.githubPat));
  });

  it('fingerprints the redacted snippet, so the ID is not a hash of the secret', () => {
    const [finding] = buildFindings([draft]).findings;
    const redactedSnippet = normaliseSnippet(redactText(snippet).text);
    expect(finding?.id).toBe(
      computeFingerprint({
        tool: 'semgrep',
        ruleId: 'js.hardcoded-credential',
        path: 'src/client.js',
        content: redactedSnippet,
        occurrence: 0,
      }),
    );
  });
});
