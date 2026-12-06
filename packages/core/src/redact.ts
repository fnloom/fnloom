/**
 * Taking secrets out of what a model or a person reads: a call's args, its result, its error text. Two checks: a field
 * whose name says it holds a secret (`apiKey`, `access_token`, `Authorization`, `sessionId`) loses its value whatever
 * it is, and any string anywhere loses the parts shaped like a secret (bearer and basic credentials, provider keys such
 * as `sk-…`, `ghp_…`, `xox…-…`, AWS access keys, JWTs, private key blocks, `password=…` pairs, and long random-looking
 * runs of base64 or hex). Pure and frontend-safe, so the hub's prompts and the web app's run cards hide the same things.
 */
import { Json } from './primitives.ts';

/** What a secret's value is replaced with. */
export const REDACTED = '[redacted]';

/** The words of a field name that mark a secret: the value is never shown. */
const SECRET_WORDS: ReadonlySet<string> = new Set([
  'token', 'tokens', 'password', 'passwords', 'passwd', 'pwd', 'passphrase', 'passcode', 'key', 'keys', 'apikey', 'secret', 'secrets',
  'authorization', 'auth', 'cookie', 'cookies', 'credential', 'credentials', 'creds', 'bearer', 'otp', 'totp', 'pin', 'signature', 'sig',
  'session', 'sessionid', 'sid', 'refresh', 'private', 'privatekey', 'ssn', 'cvv', 'cvc', 'csrf', 'xsrf', 'jwt', 'salt', 'nonce',
]);

/** A name's words run together that end like a secret's: `apikey`, `accesstoken`, `clientsecret`, `sessionid`. */
const SECRET_JOINED = /(apikey|token|password|passwd|passcode|secret|authorization|credential|privatekey|sessionid|signature|cookie)$/;

/** Whether a field name looks like it holds a secret (`apiKey`, `access_token`, `Authorization`, `client-secret`, `sessionId`). */
export function isSecretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== '');
  if (words.some((word) => SECRET_WORDS.has(word))) return true;
  return SECRET_JOINED.test(words.join(''));
}

/** Text shaped like a secret, wherever it is in a string. Each match is replaced whole. */
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bxox[abposre]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** `password=…`, `api_key: …`, `"token": "…"` in plain text: the name stays, the value goes. */
const SECRET_PAIR = /\b([A-Za-z0-9_-]*?(?:token|secret|password|passwd|passcode|api[_-]?key|access[_-]?key|private[_-]?key|session[_-]?id|signature|cookie|credential)s?)("?\s*[:=]\s*"?)(?![0-9]+\b)([^\s"',;&]{6,})/gi;

/** A run of base64 or hex characters long enough to be a key. */
const LONG_RUN = /[A-Za-z0-9+/_=-]{32,}/g;

/** Bits of entropy per character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** Whether a long run looks random (a key) rather than a word, a path or a name. */
function looksRandom(run: string): boolean {
  if ((run.match(/\//g)?.length ?? 0) > 2) return false;
  // hex: a hash, a key; mixed digits and letters
  if (/^[0-9a-fA-F]+$/.test(run)) return /[0-9]/.test(run) && /[a-fA-F]/.test(run);
  // base64: upper, lower and digits, and close to random
  return /[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run) && entropy(run) >= 4;
}

/** A string with every part shaped like a secret replaced (`REDACTED`). */
export function redactText(text: string): string {
  let out = text;
  for (const shape of SECRET_SHAPES) out = out.replace(shape, REDACTED);
  out = out.replace(SECRET_PAIR, (_whole, name: string, between: string) => `${name}${between}${REDACTED}`);
  return out.replace(LONG_RUN, (run) => (looksRandom(run) ? REDACTED : run));
}

/**
 * A value with every field whose name looks secret replaced (`REDACTED`), and the secret-shaped parts of every string
 * too. A string that is itself JSON (an outside action's text result) is read, redacted the same way, and written back.
 */
export function redactJson(value: Json): Json {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, Json> = {};
  for (const [key, field] of Object.entries(value)) out[key] = isSecretName(key) ? REDACTED : redactJson(field);
  return out;
}

function redactString(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = Json.safeParse(JSON.parse(trimmed));
      if (parsed.success && typeof parsed.data === 'object' && parsed.data !== null) return JSON.stringify(redactJson(parsed.data));
    } catch {
      // not JSON: read as text
    }
  }
  const scrubbed = redactText(text);
  // a value that was nothing but a secret says only that
  return scrubbed.trim() === REDACTED ? REDACTED : scrubbed;
}
