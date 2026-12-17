/**
 * Credential detection in text, shared by the policy (`secret: true` conditions on outbound
 * arguments) and the ledger (redaction before storage). Deterministic, no network.
 *
 * Two levels:
 * - `strict` (the default) finds values that are credentials with high confidence: provider keys
 *   and tokens with a fixed shape, private key blocks, JWTs, bearer tokens, an AWS secret access
 *   key, and assignments to UPPER_CASE names ending in PASSWORD, SECRET, TOKEN or KEY
 *   (`DB_PASSWORD=...`). Placeholders (`${X}`, `<token>`, `changeme`, `xxxx`) are not secrets.
 * - `aggressive` adds `password: hunter2`-style assignments to lowercase or mixed-case names in
 *   free text. Right for redaction, where a false positive only hides a value; too noisy to make
 *   a policy decision on.
 *
 * Every pattern is linear: bounded or single-class quantifiers, no nesting.
 */

export interface SecretHit {
  /** UTF-16 offsets of the secret value (for an assignment, the value after `=` or `:`). */
  start: number;
  end: number;
  kind: string;
}

const SHAPED: readonly [string, RegExp][] = [
  [
    'private-key',
    /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[^-]{0,20000}-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
  ],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['openai-or-anthropic-key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['aws-access-key-id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}/g],
  ['stripe-key', /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,}/g],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g],
];

/**
 * A 40-character AWS secret access key. Shape alone would also match other base64, so it needs
 * upper case, lower case and a digit, and exactly 40 characters (longer base64 runs are data);
 * a git commit hash is lowercase hex and never matches.
 */
const AWS_SECRET = /(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;

/** `DB_PASSWORD=...`, `export API_KEY="..."`, `STRIPE_SECRET: ...`. Group 2 is the value. */
const ENV_ASSIGN =
  /\b((?:[A-Z][A-Z0-9_]{0,60})?(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|SECRET_KEY|CREDENTIALS?))\s{0,3}[=:]\s{0,3}["']?([^\s"'`,;]{6,512})/g;

/** `password: hunter2`, `"apiKey": "..."`, `client_secret=...` in any case. Group 2 is the value. */
const ANY_ASSIGN =
  /(?<![A-Za-z0-9])((?:db[_-]?)?(?:password|passwd|pwd|passphrase|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key))["']?\s{0,3}[:=]\s{0,3}["']?([^\s"'`,;}]{3,512})/gi;

const PLACEHOLDER =
  /^(?:\$\{?|<|\[|%|\{\{)|^(?:x+|\*+|\.+|-+|changeme|change[_-]?me|example|placeholder|redacted|\[redacted\]|none|null|true|false|undefined|your[_-][\w-]*|<[^>]*>)$/i;

function aws(s: string, out: SecretHit[]): void {
  for (const m of s.matchAll(AWS_SECRET)) {
    const v = m[0];
    if (/[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v)) {
      out.push({ start: m.index, end: m.index + v.length, kind: 'aws-secret-access-key' });
    }
  }
}

function assignments(s: string, re: RegExp, kind: string, out: SecretHit[]): void {
  for (const m of s.matchAll(re)) {
    const value = m[2] ?? '';
    if (PLACEHOLDER.test(value)) continue;
    const start = m.index + m[0].length - value.length;
    out.push({ start, end: start + value.length, kind });
  }
}

/** Secret values in `s`, sorted and with overlaps merged. */
export function findSecrets(s: string, level: 'strict' | 'aggressive' = 'strict'): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const [kind, re] of SHAPED) {
    for (const m of s.matchAll(re)) hits.push({ start: m.index, end: m.index + m[0].length, kind });
  }
  aws(s, hits);
  assignments(s, ENV_ASSIGN, 'assignment', hits);
  if (level === 'aggressive') assignments(s, ANY_ASSIGN, 'assignment', hits);
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SecretHit[] = [];
  for (const h of hits) {
    const last = merged[merged.length - 1];
    if (last !== undefined && h.start <= last.end) last.end = Math.max(last.end, h.end);
    else merged.push({ ...h });
  }
  return merged;
}

/** True when any string in a JSON value carries a secret (strict level). */
export function hasSecret(v: unknown, level: 'strict' | 'aggressive' = 'strict'): boolean {
  if (typeof v === 'string') return findSecrets(v, level).length > 0;
  if (Array.isArray(v)) return v.some((x) => hasSecret(x, level));
  if (v !== null && typeof v === 'object' && !JSON.isRawJSON(v)) {
    return Object.values(v).some((x) => hasSecret(x, level));
  }
  return false;
}
