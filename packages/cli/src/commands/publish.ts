/**
 * `fnloom system publish [dir] [--dry-run]`: pack a system and publish it to the public marketplace.
 * It first checks the package as the marketplace will (the package itself, and what its listing needs), so a dry run
 * says everything that would be refused without sending anything. The marketplace then checks it again, signs it and
 * lists it; hubs install it only with that signature.
 *
 * The token is a publisher token made on the marketplace's publish page after signing in with GitHub
 * (`FNLOOM_MARKETPLACE_TOKEN`; `--token` still works but warns, since a command line shows in the process list and
 * the shell's history). `FNLOOM_MARKETPLACE_SITE` points at another marketplace (a test one).
 */
import { resolve } from 'node:path';
import { MARKETPLACE_CATEGORIES, MARKETPLACE_README, MAX_MARKETPLACE_SCREENSHOT, screenshotType, type SystemPackageManifest } from '@fnloom/core';
import { readPackage, unzip, type ZipEntry } from '@fnloom/hub/package';
import { z } from 'zod';
import { command } from '../command.ts';
import { packFolder } from './pack.ts';

/** The largest package the public marketplace takes, in bytes (zipped). */
export const MARKETPLACE_MAX_PACKAGE = 20 * 1024 * 1024;
/** The most a package may unpack to on the marketplace. */
export const MARKETPLACE_MAX_UNPACKED = 100 * 1024 * 1024;

/** What the listing check found: problems refuse the publish, notes are worth fixing. */
export interface ListingCheck {
  readonly problems: string[];
  readonly notes: string[];
}

/** Check a packed system as the marketplace will, beyond the package format: its size and what its listing shows. */
export function checkListing(manifest: SystemPackageManifest, files: readonly ZipEntry[], size: number): ListingCheck {
  const problems: string[] = [];
  const notes: string[] = [];
  if (size > MARKETPLACE_MAX_PACKAGE) problems.push(`the package is ${String(size)} bytes; the marketplace takes at most ${String(MARKETPLACE_MAX_PACKAGE)}`);
  if (manifest.description.trim().length < 10) problems.push('system.json needs a description of at least 10 characters: it is the listing\'s first line');
  const known = new Set<string>(MARKETPLACE_CATEGORIES);
  for (const category of manifest.categories ?? []) {
    if (!known.has(category)) problems.push(`"${category}" isn't a marketplace category (${MARKETPLACE_CATEGORIES.join(', ')})`);
  }
  if (manifest.icon !== undefined) {
    const icon = files.find((file) => file.path === manifest.icon);
    if (icon === undefined) problems.push(`the icon ${manifest.icon} isn't in the package`);
    else if (!/\.(?:png|svg)$/i.test(manifest.icon)) problems.push('the icon must be a .png or .svg file');
    else if (icon.bytes.byteLength > 256 * 1024) problems.push('the icon must be 256 KB or smaller');
  }
  for (const shot of manifest.screenshots ?? []) {
    const file = files.find((one) => one.path === shot.path);
    if (!shot.path.startsWith('marketplace/')) problems.push(`the screenshot ${shot.path} must be in the marketplace/ folder`);
    else if (file === undefined) problems.push(`the screenshot ${shot.path} isn't in the package`);
    else if (screenshotType(shot.path) === undefined) problems.push(`the screenshot ${shot.path} must be a .png, .jpg or .webp file`);
    else if (file.bytes.byteLength > MAX_MARKETPLACE_SCREENSHOT) problems.push(`the screenshot ${shot.path} must be ${String(MAX_MARKETPLACE_SCREENSHOT / 1024)} KB or smaller (npm run marketplace:shots compresses them)`);
  }
  if (manifest.title === undefined) notes.push('add a "title" to system.json: the friendly name the listing shows');
  if ((manifest.categories ?? []).length === 0) notes.push('add "categories" to system.json so people find it by browsing');
  if (manifest.homepage === undefined) notes.push('add a "homepage" to system.json (its repository or docs)');
  if (!files.some((file) => file.path === MARKETPLACE_README || /^readme\.md$/i.test(file.path))) notes.push(`add ${MARKETPLACE_README}: the listing's details show it (what it is for, what to ask the chat, what it needs, its limits)`);
  if ((manifest.screenshots ?? []).length === 0) notes.push('add "screenshots" to system.json (marketplace/config-desktop-light.png for a config page): the listing\'s details show them');
  return { problems, notes };
}

/** The marketplace's answer to a publish. */
const PublishAnswer = z.object({
  name: z.string(),
  version: z.string(),
  status: z.string(),
  sha256: z.string().optional(),
  problems: z.array(z.string()).default([]),
});

export const publishCommand = command({
  path: ['system', 'publish'],
  summary: 'Pack a system and publish it to the public marketplace (--dry-run: only check it).',
  usage: '[dir] [--dry-run] [--skip-typecheck] (the publisher token in FNLOOM_MARKETPLACE_TOKEN)',
  args: z.object({
    positionals: z.array(z.string()).max(1),
    values: z.object({ 'dry-run': z.boolean().default(false), token: z.string().optional(), 'skip-typecheck': z.boolean().default(false) }),
  }),
  async run({ positionals, values }, io) {
    const dir = resolve(io.cwd, positionals[0] ?? '.');
    const packed = await packFolder(dir, io, !values['skip-typecheck']);
    if (packed === undefined) return 1;
    const { manifest, bytes } = packed;
    // the package as a hub reads it: paths, manifest, every file's hash (the same check the marketplace runs)
    let check: ListingCheck;
    try {
      const read = readPackage(unzip(bytes, MARKETPLACE_MAX_UNPACKED));
      check = checkListing(read.manifest, read.files, bytes.byteLength);
    } catch (error) {
      io.out.warn(`the package would be refused: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    for (const note of check.notes) io.out.line(`note: ${note}`);
    for (const problem of check.problems) io.out.warn(`problem: ${problem}`);
    if (check.problems.length > 0) return 1;
    if (values['dry-run']) {
      io.out.line(`${manifest.name} ${manifest.version} is ready to publish (${String(bytes.byteLength)} bytes)`);
      return 0;
    }
    // a token on the command line shows in the process list and the shell's history: the setting is the way to pass it
    if (values.token !== undefined) io.out.warn('--token shows in the process list and your shell history: set FNLOOM_MARKETPLACE_TOKEN instead');
    const token = io.env['FNLOOM_MARKETPLACE_TOKEN'] ?? values.token;
    if (token === undefined || token.trim() === '') {
      io.out.warn('a publisher token is needed: sign in with GitHub on the marketplace\'s publish page, make a token, then set FNLOOM_MARKETPLACE_TOKEN');
      return 1;
    }
    const site = (io.env['FNLOOM_MARKETPLACE_SITE'] ?? 'https://fnloom.com').replace(/\/+$/, '');
    const get = io.fetch ?? ((input, init) => fetch(input, init));
    let response: Response;
    try {
      response = await get(`${site}/api/publisher/packages`, {
        method: 'POST',
        headers: { 'content-type': 'application/zip', authorization: `Bearer ${token.trim()}` },
        body: new Uint8Array(bytes),
      });
    } catch (error) {
      io.out.warn(`couldn't reach the marketplace at ${site}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    const body: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const parsed = z.object({ error: z.string().optional(), problems: z.array(z.string()).optional() }).safeParse(body);
      io.out.warn(`the marketplace refused it (${String(response.status)}): ${parsed.success ? parsed.data.error ?? '' : ''}`);
      for (const problem of parsed.success ? parsed.data.problems ?? [] : []) io.out.warn(`problem: ${problem}`);
      return 1;
    }
    const answer = PublishAnswer.parse(body);
    io.out.line(`published ${answer.name} ${answer.version}: ${answer.status}`);
    for (const problem of answer.problems) io.out.warn(`note from the marketplace: ${problem}`);
    return 0;
  },
});
