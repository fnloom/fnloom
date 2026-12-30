/**
 * What every hub process that opens the hub's data reads first: its settings from the given values (the environment
 * over `.env`), the license entered in Settings › License (with the list of licenses taken back, and the packages it
 * installed), and the extensions `FNLOOM_EXTENSIONS` names. The hub's own start (`main.ts`), its one-shot commands, and
 * the CLI's `reset-password` (`boot/reset-password.ts`) all start here, so each sees the store driver (and the tables)
 * an extension adds.
 */
import type { Logger } from '@ayepi/log';
import { HUB_SETTINGS, parseHubSettings, type HubSettings } from './env.ts';
import { HUB_INFO, HUB_PACKAGE_DIR } from './info.ts';
import { HubLicense } from '../extensions/hub-license.ts';
import { loadExtensions } from '../extensions/load.ts';
import type { HubExtensions } from '../extensions/index.ts';

/** The hub's settings and extensions, loaded. */
export interface LoadedHub {
  readonly settings: HubSettings;
  readonly extensions: HubExtensions & { refresh(now: number): Promise<void>; readonly license: HubLicense };
}

/** Read the settings from `values` (they become the hub's settings for this process), then load the license and the extensions. */
export async function loadHub(values: Readonly<Record<string, unknown>>, log: Logger): Promise<LoadedHub> {
  HUB_SETTINGS.set(values);
  /** The same values as text, for the extensions' settings. */
  const texts = Object.fromEntries(Object.entries(values).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value]] : [])));
  const settings = parseHubSettings();
  const hubKeys = new Set(HUB_SETTINGS.describe().flatMap((field) => field.vars));
  // Settings › License: the license entered there, the list of licenses taken back, and the packages installed
  const license = new HubLicense({
    data: settings.hubEnv.FNLOOM_DATA, service: settings.extensionsEnv.FNLOOM_LICENSE_SERVICE, extraKeys: settings.extensionsEnv.FNLOOM_LICENSE_KEYS,
    revocations: settings.extensionsEnv.FNLOOM_LICENSE_REVOCATIONS, version: HUB_INFO.version, log,
  });
  await license.load();
  license.sweep();
  const packages = license.installed().map((one) => ({ name: one.name, version: one.version, ...(one.fnloom === undefined ? {} : { fnloom: one.fnloom }), entry: license.entryOf(one) }));
  const extensions = {
    ...await loadExtensions(settings.extensionsEnv.FNLOOM_EXTENSIONS, HUB_PACKAGE_DIR, { env: texts, hubKeys, now: Date.now(), log, licenses: license }, {
      packages, root: license.home, version: HUB_INFO.version, report: license,
    }),
    license,
  };
  return { settings, extensions };
}
