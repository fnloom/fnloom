/**
 * Where the config kit's parts find what they draw with: the app's components (`APP_COMPONENTS`, which the app
 * provides everywhere, or a page host's) and its admin parts (`APP_PARTS`, provided on config pages and system pages),
 * and the config page's host (`CONFIG_HOST`: saved and draft, Save) when there is one.
 */
import { computed, inject, ref, type ComputedRef, type InjectionKey } from 'vue';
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

/**
 * Whether a config page holds its fields' problems back (`ConfigPage` provides it): on a first run, until the person
 * presses Save, a field shows its problem only once they have edited it, so a fresh page isn't red before anything is
 * typed.
 */
export interface ConfigReveal {
  readonly held: boolean;
}

/** Where `ConfigPage` provides `ConfigReveal`. */
export const CONFIG_REVEAL: InjectionKey<ConfigReveal> = Symbol.for('harness.configReveal');

/**
 * A field's problem as it shows: held back (`''`) on a first run until the field is edited (`touch`) or Save is
 * pressed; outside a config page, or once something is saved, always as given.
 */
export function useShownProblem(problem: () => string): { readonly shown: ComputedRef<string>; readonly touch: () => void } {
  const reveal = inject(CONFIG_REVEAL, undefined);
  const touched = ref(false);
  return {
    shown: computed(() => (reveal?.held === true && !touched.value ? '' : problem())),
    touch: () => { touched.value = true; },
  };
}

/** The config page's host, or undefined outside a config page (a test, a preview). */
export function useConfigHost(): ConfigHost | undefined {
  return inject(CONFIG_HOST, undefined);
}
