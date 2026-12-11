/**
 * The marketplace details the mock hub answers (`marketplaceDetails`), worked out as a hub works them out from a
 * package (`marketplaceDetailsOf`): each system's real contract, its `marketplace/README.md`, and the screenshots its
 * `system.json` lists, read from its folder (`systems/<name>/`, or a system from outside's `folder`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MARKETPLACE_README, MAX_MARKETPLACE_SCREENSHOT, SystemPackageManifest, dataUrl, marketplaceDetailsOf, screenshotType, type MarketplaceDetails, type MarketplaceScreenshot,
} from '@fnloom/core';
import { manifestOf } from '@fnloom/sdk';
import { EXTRA_CONFIG_SYSTEMS } from './extra.ts';
import { CONFIG_SYSTEMS } from './systems.ts';

/** Where the first-party systems are. */
const SYSTEMS = fileURLToPath(new URL('../../systems/', import.meta.url));

/** A system's folder: its own when it comes from outside, else `systems/<name>`; undefined when it has none here. */
export function systemFolder(name: string): string | undefined {
  const folder = EXTRA_CONFIG_SYSTEMS[name]?.folder ?? join(SYSTEMS, name);
  return existsSync(join(folder, 'system.json')) ? folder : undefined;
}

/** One system's details, from its folder and contract. */
export async function folderDetails(name: string): Promise<MarketplaceDetails | undefined> {
  const folder = systemFolder(name);
  const contract = CONFIG_SYSTEMS[name];
  if (folder === undefined || contract === undefined) return undefined;
  const manifest = SystemPackageManifest.parse(JSON.parse(readFileSync(join(folder, 'system.json'), 'utf8')));
  const readmeFile = join(folder, MARKETPLACE_README);
  const screenshots: MarketplaceScreenshot[] = (manifest.screenshots ?? []).flatMap((shot) => {
    const file = join(folder, shot.path);
    const type = screenshotType(shot.path);
    if (!existsSync(file) || type === undefined) return [];
    const bytes = new Uint8Array(readFileSync(file));
    return bytes.byteLength > MAX_MARKETPLACE_SCREENSHOT ? [] : [{ title: shot.title, path: shot.path, src: dataUrl(bytes, type) }];
  });
  return marketplaceDetailsOf(await manifestOf(contract, { version: manifest.version }), {
    version: manifest.version, description: manifest.description, permissions: manifest.permissions, screenshots,
    ...(existsSync(readmeFile) ? { readme: readFileSync(readmeFile, 'utf8') } : {}),
  });
}

/** Every system's details, by system name. */
export async function marketDetails(): Promise<Record<string, MarketplaceDetails>> {
  const out: Record<string, MarketplaceDetails> = {};
  for (const name of Object.keys(CONFIG_SYSTEMS)) {
    const details = await folderDetails(name);
    if (details !== undefined) out[name] = details;
  }
  return out;
}
