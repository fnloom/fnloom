/**
 * Signing release manifests and channel indexes (Ed25519). The signature covers the file's exact bytes and is written
 * beside it as `<file>.sig` (base64, one line). Hubs verify it against the release keys compiled into them, so the
 * private key never leaves the release environment: a protected GitHub Actions secret only the self-hosted build
 * machine's signing job can use, with the owner as required approver (and a second review for a release with a custom
 * updater or data access).
 *
 * `npx tsx scripts/release/sign.ts sign <file>…` signs with `FNLOOM_RELEASE_KEY` (PKCS#8 PEM);
 * `npx tsx scripts/release/sign.ts verify <file> <public key PEM file>` checks one;
 * `npx tsx scripts/release/sign.ts verify-trusted <file>…` checks each `<file>.sig` against the keys hubs trust
 * (`TRUSTED_RELEASE_KEYS`, compiled into the hub): the release job runs it after signing, so a secret that isn't one of
 * those keys fails the release instead of shipping files no hub accepts;
 * `npm run release:keygen -- <folder>` (`sign.ts keygen`) makes a key pair in a folder outside every repository: the
 * private half (`release-key.pem`) goes into the secret, the public half into `TRUSTED_RELEASE_KEYS` (in a release signed
 * with the old key, when it replaces one). It never prints the private key.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { signatureProblem, signedByAny, TRUSTED_RELEASE_KEYS, type TrustedKey } from '../../packages/hub/src/updates/keys.ts';

/** The signature of some bytes, base64. */
export function signBytes(bytes: Uint8Array, privateKeyPem: string): string {
  return sign(null, bytes, createPrivateKey(privateKeyPem)).toString('base64');
}

/** Whether a base64 signature is a key's over these bytes. */
export function verifyBytes(bytes: Uint8Array, signature: string, publicKeyPem: string): boolean {
  try {
    return verify(null, bytes, createPublicKey(publicKeyPem), Buffer.from(signature.trim(), 'base64'));
  } catch {
    return false;
  }
}

/** Sign a file, writing `<file>.sig`; returns its path. */
export function signFile(file: string, privateKeyPem: string): string {
  const out = `${file}.sig`;
  writeFileSync(out, `${signBytes(readFileSync(file), privateKeyPem)}\n`);
  return out;
}

/** The git work tree a folder is in (a `.git` in it or a parent), or undefined: a private key must never land in one. */
export function repositoryOf(dir: string): string | undefined {
  let at = resolve(dir);
  for (;;) {
    if (existsSync(join(at, '.git'))) return at;
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

/**
 * Why a signed file isn't one hubs would trust, or undefined when it is: its `.sig` must be a trusted key's signature
 * over its bytes, and a file that names its key (`keyId`, a manifest) must be signed by that key.
 */
export function untrusted(file: string, keys: readonly TrustedKey[] = TRUSTED_RELEASE_KEYS, now: number = Date.now()): string | undefined {
  const sigFile = `${file}.sig`;
  if (!existsSync(sigFile)) return `${file} has no signature`;
  const bytes = readFileSync(file);
  const signature = readFileSync(sigFile, 'utf8');
  let keyId: unknown;
  try { const parsed: unknown = JSON.parse(bytes.toString('utf8')); keyId = typeof parsed === 'object' && parsed !== null && 'keyId' in parsed ? parsed.keyId : undefined; } catch { keyId = undefined; }
  if (typeof keyId === 'string') {
    const problem = signatureProblem(bytes, signature, keyId, keys, { now });
    return problem === undefined ? undefined : `${file}: ${problem}`;
  }
  return signedByAny(bytes, signature, keys, { now }) === undefined ? `${file}: no key hubs trust signed it` : undefined;
}

/** A new Ed25519 key pair, as PEM. */
export function newKeyPair(): { readonly publicKey: string; readonly privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

if (process.argv[1]?.endsWith('sign.ts') === true) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'sign') {
    const key = process.env['FNLOOM_RELEASE_KEY'];
    if (key === undefined || key === '') { console.error('FNLOOM_RELEASE_KEY is not set: nothing signed'); process.exit(2); }
    for (const file of args) console.info(`signed ${signFile(file, key)}`);
  } else if (command === 'verify' && args.length === 2) {
    const [file = '', keyFile = ''] = args;
    const ok = verifyBytes(readFileSync(file), readFileSync(`${file}.sig`, 'utf8'), readFileSync(keyFile, 'utf8'));
    console.info(ok ? `${file}: good signature` : `${file}: BAD signature`);
    process.exit(ok ? 0 : 1);
  } else if (command === 'verify-trusted' && args.length > 0) {
    const problems = args.map((file) => untrusted(file)).filter((problem) => problem !== undefined);
    for (const problem of problems) console.error(`problem: ${problem}`);
    if (problems.length === 0) console.info(`${String(args.length)} file(s) signed by a key hubs trust`);
    process.exit(problems.length === 0 ? 0 : 1);
  } else if (command === 'keygen' && args.length === 1) {
    const [dir = ''] = args;
    const repository = repositoryOf(dir);
    if (repository !== undefined) { console.error(`refusing to write a private key inside the repository at ${repository}: give a folder outside every repository`); process.exit(2); }
    mkdirSync(dir, { recursive: true });
    const pair = newKeyPair();
    writeFileSync(join(dir, 'release-key.pub.pem'), pair.publicKey);
    writeFileSync(join(dir, 'release-key.pem'), pair.privateKey, { mode: 0o600 });
    console.info(`wrote ${join(dir, 'release-key.pub.pem')} and ${join(dir, 'release-key.pem')} (keep the private one out of every repository)`);
  } else {
    console.error('usage: sign.ts sign <file>… | verify <file> <public key PEM> | verify-trusted <file>… | keygen <folder>');
    process.exit(2);
  }
}
