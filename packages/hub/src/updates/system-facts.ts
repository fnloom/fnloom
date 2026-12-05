/**
 * What the compatibility check knows about each system (`CheckFacts.systems`): where it came from, the link protocols
 * and SDK it said it speaks when it last connected, the hub versions and Node.js its `system.json` names, and the hub
 * fns it called lately. Hellos aren't stored, so this process remembers the last one per system (`rememberHello`); a
 * system that hasn't connected since the hub started shows what its files say.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstallSource, SystemFacts } from '@fnloom/core';
import { z } from 'zod';

/** What a hello said that the check reads. */
export interface HelloFacts {
  readonly protocol: number;
  readonly protocols?: { readonly min: number; readonly max: number } | undefined;
  readonly sdk?: string | undefined;
  readonly version: string;
}

const hellos = new Map<string, HelloFacts>();

/** Remember a system's last hello (the link calls this once a system proved who it is). */
export function rememberHello(name: string, hello: HelloFacts): void {
  hellos.set(name, { protocol: hello.protocol, protocols: hello.protocols, sdk: hello.sdk, version: hello.version });
}

/** The last hello of a system, if it connected since this hub started. */
export function lastHello(name: string): HelloFacts | undefined {
  return hellos.get(name);
}

/** What a `system.json` says about the hubs and Node.js it runs with. */
const SystemJson = z.object({ hub: z.string().optional(), server: z.object({ node: z.string().optional() }).optional() });

/** A system folder's `system.json` ranges, when it has one. */
export function folderRanges(dir: string): { hub?: string; node?: string } {
  try {
    const file = join(dir, 'system.json');
    if (!existsSync(file)) return {};
    const parsed = SystemJson.parse(JSON.parse(readFileSync(file, 'utf8')));
    return { ...(parsed.hub === undefined ? {} : { hub: parsed.hub }), ...(parsed.server?.node === undefined ? {} : { node: parsed.server.node }) };
  } catch {
    return {};
  }
}

/** Where an installed system came from, as the check names it. */
export function sourceOf(source: InstallSource | undefined, bundled: boolean): SystemFacts['source'] {
  if (bundled) return 'bundled';
  if (source === undefined) return 'paired-remote';
  if ('path' in source) return 'custom-path';
  if ('package' in source) return source.package.startsWith('@fnloom/system-') ? 'marketplace' : 'custom-package';
  return 'custom-package';
}

/** One system's facts. */
export function systemFacts(input: {
  readonly name: string;
  readonly version?: string | undefined;
  readonly connected: boolean;
  readonly installed?: { readonly source: InstallSource; readonly dir: string } | undefined;
  /** The folder of a system that ships with fnloom, if this is one. */
  readonly bundledDir?: string | undefined;
  /** Hub fns it called lately. */
  readonly calls: readonly string[];
}): SystemFacts {
  const hello = lastHello(input.name);
  const dir = input.installed?.dir ?? input.bundledDir;
  const ranges = dir === undefined ? {} : folderRanges(dir);
  return {
    name: input.name,
    source: sourceOf(input.installed?.source, input.installed === undefined && input.bundledDir !== undefined),
    connected: input.connected,
    calls: [...new Set(input.calls)].sort(),
    capabilities: [],
    ...((hello?.version ?? input.version) === undefined ? {} : { version: hello?.version ?? input.version }),
    ...(hello === undefined ? {} : { protocol: hello.protocol }),
    ...(hello?.protocols === undefined ? {} : { protocols: { min: hello.protocols.min, max: hello.protocols.max } }),
    ...(hello?.sdk === undefined ? {} : { sdk: hello.sdk }),
    ...ranges,
  };
}
