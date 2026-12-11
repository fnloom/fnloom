/**
 * Where the config kit's parts find what they draw with: the app's components (`APP_COMPONENTS`, which the app
 * provides everywhere, or a page host's) and its admin parts (`APP_PARTS`, provided on config pages and system pages),
 * and the config page's host (`CONFIG_HOST`: saved and draft, Save) when there is one.
 */
import { inject } from 'vue';
import { APP_PARTS, type AppPartComponents } from '../app-parts.ts';
import { APP_COMPONENTS, CONFIG_HOST, PAGE_HOST, type ConfigHost, type SharedComponents } from '../client.ts';

/** The app's components and admin parts; throws, saying where to draw it, when the app gave neither. */
export function useConfigParts(): SharedComponents & AppPartComponents {
  const shared = inject(APP_COMPONENTS, undefined) ?? inject(PAGE_HOST, undefined)?.components;
  const parts = inject(APP_PARTS, undefined)?.components;
  if (shared === undefined || parts === undefined) {
    throw new Error('the config kit draws with the app\'s parts (APP_COMPONENTS and APP_PARTS): draw it in a config component or a system page');
  }
  return { ...shared, ...parts };
}

/** The config page's host, or undefined outside a config page (a test, a preview). */
export function useConfigHost(): ConfigHost | undefined {
  return inject(CONFIG_HOST, undefined);
}
