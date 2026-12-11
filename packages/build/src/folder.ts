/**
 * A system folder as a build reads it: `system.json` at its root (`SystemPackageManifest`), `shared/`, `server/`,
 * `client/`, and `dist/`, what `harness system build` makes and `pack` zips. In `dist/` the entries point at the
 * built files (`server/main.js`, `client/index.js`) and `system.json` has no file list until `pack` adds one.
 */
import { dirname, join } from 'node:path';
import { PACKAGE_MANIFEST_FILE, SystemPackageManifest } from '@fnloom/core';
import { z } from 'zod';
import type { BuildFiles } from './files.ts';

/** The build output folder of a system folder. */
export const DIST = 'dist';
/** The built entries inside `dist/`. */
export const BUILT = { server: 'server/main.js', client: 'client/index.js' } as const;
/** Folders a build never reads from, and `new` never copies. */
export const NOT_SOURCE = ['node_modules', DIST, '.types', '.harness', 'coverage'] as const;

/** Why a system folder can't be used. */
export class FolderError extends Error {
  override readonly name = 'FolderError';
}

/** Read and check a folder's `system.json`. */
export async function readSystemJson(files: BuildFiles, dir: string): Promise<SystemPackageManifest> {
  const path = join(dir, PACKAGE_MANIFEST_FILE);
  if (await files.stat(path) === undefined) { throw new FolderError(`${dir} has no ${PACKAGE_MANIFEST_FILE}: is it a system folder?`); }
  let json: unknown;
  try {
    json = JSON.parse(await files.readText(path));
  } catch {
    throw new FolderError(`${path} is not JSON`);
  }
  const parsed = SystemPackageManifest.safeParse(json);
  if (!parsed.success) { throw new FolderError(`${path}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`); }
  return parsed.data;
}

/** The part of a folder's `package.json` a build reads: the packages its code imports. */
const PackageDependencies = z.looseObject({ dependencies: z.record(z.string(), z.string()).optional() });

/**
 * The packages a folder's `package.json` depends on that no `node_modules` from the folder up holds: a system written
 * outside a fnloom checkout before `npm install` has run in it. Inside a checkout the workspaces' packages are found
 * in its root `node_modules`. None when the folder has no `package.json`, or one that isn't JSON (the build says so).
 */
export async function uninstalledPackages(files: BuildFiles, dir: string): Promise<string[]> {
  const path = join(dir, 'package.json');
  if (await files.stat(path) === undefined) { return []; }
  let parsed: z.infer<typeof PackageDependencies>;
  try {
    parsed = PackageDependencies.parse(JSON.parse(await files.readText(path)));
  } catch {
    return [];
  }
  const missing: string[] = [];
  for (const name of Object.keys(parsed.dependencies ?? {})) {
    if (!await installedFrom(files, dir, name)) { missing.push(name); }
  }
  return missing;
}

/** Whether a package is in a `node_modules` in `dir` or a folder above it, as Node and Vite look for it. */
async function installedFrom(files: BuildFiles, dir: string, name: string): Promise<boolean> {
  for (let at = dir; ; at = dirname(at)) {
    if ((await files.stat(join(at, 'node_modules', name)))?.kind === 'folder') { return true; }
    if (dirname(at) === at) { return false; }
  }
}

/** Refuse a folder whose packages aren't installed, saying to run `npm install` in it. */
export async function checkInstalled(files: BuildFiles, dir: string): Promise<void> {
  const missing = await uninstalledPackages(files, dir);
  if (missing.length === 0) { return; }
  throw new FolderError(`${dir} has packages to install first (${missing.join(', ')} from its package.json): run npm install in that folder, then build it again`);
}

/** The manifest `build` writes into `dist/`: entries pointing at the built files, no file list. */
export function builtManifest(manifest: SystemPackageManifest): SystemPackageManifest {
  const { files: _files, client, ...rest } = manifest;
  return { ...rest, server: { ...manifest.server, entry: BUILT.server }, ...(client === undefined ? {} : { client: { entry: BUILT.client } }) };
}

/** Whether `dist/` is missing or older than anything in the source folder. */
export async function isStale(files: BuildFiles, dir: string): Promise<boolean> {
  const built = await files.stat(join(dir, DIST, PACKAGE_MANIFEST_FILE));
  if (built === undefined) { return true; }
  for (const file of await files.walk(dir, NOT_SOURCE)) {
    const seen = await files.stat(file);
    if (seen !== undefined && seen.modified > built.modified) { return true; }
  }
  return false;
}
