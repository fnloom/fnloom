/**
 * Systems an extension package carries (`HubExtension.systems`): the Pro and Enterprise packages ship their paid source
 * systems (Google Drive, Dropbox, SharePoint, GitHub, GitLab) as system folders inside the package. Once the extension
 * loads, an admin adds an instance of one the same way as a bundled system (`addSource` in `api/admin-ops.ts`); one
 * whose capability this hub doesn't have is refused, and the hub refuses its manifest too (`link/handlers.ts`).
 */
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { CapabilityName, SystemName } from '@fnloom/core';

/** One system folder an extension carries. */
export interface ExtensionSystem {
  /** The system's name (its `system.json` name). */
  readonly name: SystemName;
  /** The system's folder: an absolute path inside the extension package. */
  readonly dir: string;
  /** The capability it needs (its manifest's); absent: none. */
  readonly capability?: CapabilityName;
}

/** The systems the loaded extensions carry, by name (the first extension to carry a name wins). */
export class ExtensionSystems {
  readonly #systems = new Map<string, ExtensionSystem>();

  add(systems: readonly ExtensionSystem[]): void {
    for (const system of systems) {
      if (!isAbsolute(system.dir)) throw new Error(`an extension's system ${system.name} must name an absolute folder`);
      if (!this.#systems.has(system.name)) this.#systems.set(system.name, system);
    }
  }

  get(name: string): ExtensionSystem | undefined {
    return this.#systems.get(name);
  }

  list(): readonly ExtensionSystem[] {
    return [...this.#systems.values()];
  }
}

/** The process's registry: filled at start from the loaded extensions. */
export const extensionSystems = new ExtensionSystems();

/**
 * A file of a carried system's folder by its package path (`system.json`, `dist/contract.json`,
 * `marketplace/README.md`), for its marketplace details; undefined when no loaded extension carries the system, the
 * path leaves its folder, or the file isn't there.
 */
export async function carriedFile(system: string, path: string, systems: ExtensionSystems = extensionSystems): Promise<Uint8Array | undefined> {
  const carried = systems.get(system);
  if (carried === undefined) return undefined;
  const at = resolve(carried.dir, path);
  const inside = relative(carried.dir, at);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return undefined;
  try {
    return new Uint8Array(await readFile(at));
  } catch {
    return undefined;
  }
}
