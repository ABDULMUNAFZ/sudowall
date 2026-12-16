import { describe, expect, it } from 'vitest';
import { findSecrets, hasSecret } from '../src/index.js';

// Built by concatenation so secret scanners do not flag the fixtures.
const AWS_ID = 'AKIA' + 'Z7Q2XK4MNP3R5T8W';
const AWS_SECRET = 'wJalrXUtnFEMI' + '/K7MDENG/bPxRfiCY9vQ2kLs3Tz';
const GH = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const OPENAI = 'sk-proj-' + 'Zx8Kq2Lm9Np4Rt7Vw3Yb6Cd1';

const found = (s: string, level?: 'strict' | 'aggressive') =>
  findSecrets(s, level).map((h) => s.slice(h.start, h.end));

describe('findSecrets', () => {
  it('finds provider keys and tokens', () => {
    expect(found(`id ${AWS_ID} key ${AWS_SECRET}`)).toEqual([AWS_ID, AWS_SECRET]);
    expect(found(`token=${GH}`)).toEqual([GH]);
    expect(found(`OPENAI ${OPENAI}.`)).toEqual([OPENAI]);
  });

  it('finds the value of UPPER_CASE credential assignments', () => {
    const key = 'k8s9' + 'd7f6g5h4';
    const text = `DB_PASSWORD=Sup3r-s3cret! API_KEY="${key}" export STRIPE_SECRET: abcdef123`;
    expect(found(text)).toEqual(['Sup3r-s3cret!', key, 'abcdef123']);
  });

  it('leaves placeholders, short values, commit hashes and ordinary prose alone', () => {
    for (const s of [
      'DB_PASSWORD=${DB_PASSWORD}',
      'API_KEY=<your key>',
      'API_KEY=changeme',
      'GITHUB_TOKEN=xxxxxxxx',
      'TOKEN=abc',
      'commit 3f9c2a7d4e1b8f6a0c5d9e2b7a4f1c8d3e6b9a0f',
      'The password policy changed; reset your password from the settings page.',
      'send 0.1 ETH to 0x52908400098527886E0F7030069857D2E4169EE7',
    ]) {
      expect(found(s), s).toEqual([]);
    }
  });

  it('finds lowercase password assignments only at the aggressive level (redaction)', () => {
    const s = 'login with password: hunter2 and "apiKey": "q1w2e3r4"';
    expect(found(s)).toEqual([]);
    expect(found(s, 'aggressive')).toEqual(['hunter2', 'q1w2e3r4']);
  });

  it('hasSecret walks JSON values', () => {
    expect(hasSecret({ body: 'all fine', meta: [1, { x: `use ${GH}` }] })).toBe(true);
    expect(hasSecret({ body: 'all fine', n: 3 })).toBe(false);
  });
});
