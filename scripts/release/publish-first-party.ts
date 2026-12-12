/**
 * Publish fnloom's own systems (the premade ones, `packages/cli/src/premade.ts`) to the public marketplace, so every hub
 * finds them under Browse systems and the install dialog's Marketplace choice:
 *
 *   npm run marketplace:first-party [-- --apply] [--only database,web] [--site https://fnloom.com]
 *
 * Each system is packed as `fnloom system publish` packs it (`packFolder`: built when stale, sealed, zipped) and checked
 * the same way (`checkListing`). Then the marketplace's own record decides:
 *
 * - the version isn't there: published (with `--apply`; a dry run only says so);
 * - the version is there with the same bytes: nothing to do;
 * - the version is there with other bytes: refused here, since a version is never published twice. Bump the
 *   system's version in its system.json.
 *
 * Publishing goes through the site's admin-only first-party route (`POST /api/admin/marketplace/packages`), the only
 * way the reserved names of fnloom's own systems can be published. It is listed under the publisher `fnloom`, verified
 * and reviewed. The site's admin token comes from `FNLOOM_SITE_ADMIN_TOKEN` (never the command line).
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256Of } from '@fnloom/core';
import { readPackage, unzip } from '@fnloom/hub/package';
import { packFolder } from '../../packages/cli/src/commands/pack.ts';
import { checkListing, MARKETPLACE_MAX_UNPACKED } from '../../packages/cli/src/commands/publish.ts';
import { nodeIo } from '../../packages/cli/src/io.ts';
import { PREMADE } from '../../packages/cli/src/premade.ts';
import { z } from 'zod';

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    only: { type: 'string' },
    site: { type: 'string', default: process.env['FNLOOM_MARKETPLACE_SITE'] ?? 'https://fnloom.com' },
    'skip-typecheck': { type: 'boolean', default: false },
  },
});
const ROOT = resolve(import.meta.dirname, '..', '..');
const site = values.site.replace(/\/+$/, '');
const only = values.only?.split(',').map((one) => one.trim()).filter((one) => one !== '');
const names = Object.keys(PREMADE).filter((name) => only === undefined || only.includes(name));
const unknown = (only ?? []).filter((name) => !(name in PREMADE));
if (unknown.length > 0) { console.error(`not a premade system: ${unknown.join(', ')}`); process.exit(1); }
const token = process.env['FNLOOM_SITE_ADMIN_TOKEN']?.trim();
if (values.apply && (token === undefined || token === '')) {
  console.error("FNLOOM_SITE_ADMIN_TOKEN isn't set: the site's ADMIN_TOKEN, needed to publish fnloom's own systems");
  process.exit(1);
}

/** A request again after a passing refusal (rate limit, the edge busy right after a large upload): 2, 4, 8, 16 s. */
async function patient(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, init);
    if (![429, 502, 503, 504].includes(response.status) || attempt >= 4) return response;
    const wait = Number(response.headers.get('retry-after')) || 2 ** (attempt + 1);
    await new Promise((done) => setTimeout(done, wait * 1000));
  }
}

/** What the marketplace says about a system: its versions and their SHA-256. */
const Listed = z.object({ versions: z.array(z.object({ version: z.string(), sha256: z.string() })).optional() });
/** What the first-party route answers when it refuses an upload. */
const Refusal = z.object({ error: z.string().optional(), problems: z.array(z.string()).optional() }).catch({});

/** The versions the marketplace has of a system, by version: their SHA-256. */
async function published(name: string): Promise<Map<string, string>> {
  const response = await patient(`${site}/api/marketplace/hub/v1/systems/${encodeURIComponent(name)}`);
  if (response.status === 404) return new Map();
  if (!response.ok) throw new Error(`the marketplace answered ${String(response.status)} about ${name}`);
  const body = Listed.parse(await response.json());
  return new Map((body.versions ?? []).map((one) => [one.version, one.sha256]));
}

const io = nodeIo(ROOT, process.env);
let failed = 0;
for (const name of names) {
  const packed = await packFolder(join(ROOT, 'systems', name), io, !values['skip-typecheck']);
  if (packed === undefined) { console.error(`${name}: the build failed`); failed++; continue; }
  const { manifest, bytes } = packed;
  const read = readPackage(unzip(bytes, MARKETPLACE_MAX_UNPACKED));
  const check = checkListing(read.manifest, read.files, bytes.byteLength);
  if (check.problems.length > 0) { console.error(`${name}: ${check.problems.join('; ')}`); failed++; continue; }
  const sha256 = await sha256Of(bytes);
  const have = (await published(name)).get(manifest.version);
  const label = `${name} ${manifest.version} (${(bytes.byteLength / 1024).toFixed(0)} KB, runs ${manifest.runsOn})`;
  if (have === sha256) { console.log(`${label}: published already`); continue; }
  if (have !== undefined) {
    console.error(`${label}: the marketplace has ${manifest.version} with other bytes; bump the version in systems/${name}/system.json`);
    failed++;
    continue;
  }
  if (!values.apply) { console.log(`${label}: would publish (--apply)`); continue; }
  // a retried upload can't publish twice: a version is published once, and a 409 is checked against the feed below
  const response = await patient(`${site}/api/admin/marketplace/packages`, {
    method: 'POST', headers: { 'content-type': 'application/zip', authorization: `Bearer ${token ?? ''}` }, body: new Uint8Array(bytes),
  });
  const answer = Refusal.parse(await response.json().catch(() => ({})));
  // a 409 after a retry: an earlier try got through; it counts when the marketplace now has exactly these bytes
  if (response.status === 409 && (await published(name)).get(manifest.version) === sha256) { console.log(`${label}: published`); continue; }
  if (!response.ok) {
    console.error(`${label}: refused (${String(response.status)}) ${answer.error ?? ''} ${(answer.problems ?? []).join('; ')}`.trim());
    failed++;
    continue;
  }
  console.log(`${label}: published`);
}
process.exit(failed > 0 ? 1 : 0);
