/**
 * Systems kept outside this repository whose config pages the `system-configs` feature shoots too: each module
 * `FNLOOM_UI_CONFIG_EXTRA` names (paths, separated by `;` on Windows or `:` elsewhere, as `PATH` is) exports
 * `configExtra`, its systems by name, each with its contract, its client entry when it draws its own config, and its
 * table of states. Their shots go where the built-in systems' go (`ui-tests/shots/system-configs/<system>/`, which git
 * ignores, so a private system's shots stay out of this repository). Both the mock (`ui-tests/mock.ts --configs`,
 * which builds their clients) and the feature (which shoots their states) load the same modules.
 *
 *   FNLOOM_UI_CONFIG_EXTRA=/work/other/ui-tests/system-configs.ts npm run ui-tests:configs
 */
import { delimiter, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AnyContract } from '@fnloom/sdk';
import type { ConfigShot } from './table.ts';

/**
 * One system from outside: its contract, where its client starts (absent: it has no config page of its own), its
 * states, and its folder (`npm run marketplace:shots` writes its marketplace screenshot into `<folder>/marketplace/`).
 */
export interface ConfigExtraSystem {
  readonly contract: AnyContract;
  /** The system's folder (where its `system.json` is), absolute. */
  readonly folder?: string | undefined;
  readonly client?: string | undefined;
  readonly shots?: readonly ConfigShot[] | undefined;
}

/** What a module `FNLOOM_UI_CONFIG_EXTRA` names exports as `configExtra`. */
export interface ConfigExtra {
  readonly systems: Readonly<Record<string, ConfigExtraSystem>>;
}

/** Whether a module's export is a `ConfigExtra`. */
function isExtra(value: unknown): value is ConfigExtra {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'systems') === 'object';
}

/** Every system the modules `FNLOOM_UI_CONFIG_EXTRA` names add, by name (a later module's wins). */
async function loadExtra(): Promise<Readonly<Record<string, ConfigExtraSystem>>> {
  const paths = (process.env['FNLOOM_UI_CONFIG_EXTRA'] ?? '').split(delimiter).map((path) => path.trim()).filter((path) => path !== '');
  const out: Record<string, ConfigExtraSystem> = {};
  for (const path of paths) {
    const loaded: unknown = await import(pathToFileURL(resolve(path)).href);
    const extra: unknown = typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, 'configExtra') : undefined;
    if (!isExtra(extra)) { throw new Error(`${path} exports no configExtra ({ systems })`); }
    Object.assign(out, extra.systems);
  }
  return out;
}

/** The systems from outside this repository, by name. */
export const EXTRA_CONFIG_SYSTEMS: Readonly<Record<string, ConfigExtraSystem>> = await loadExtra();

