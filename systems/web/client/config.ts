/**
 * web's config page's logic (`WebConfig.vue`): the config it starts from, a field set or left out for the machine's
 * setting, when pages run in the browser in words, the problems to fix before saving (by field path), and the search
 * and browser checks' answers in the page's words.
 */
import type { Infer } from '@fnloom/sdk';
import { SECRET_KEPT, type CheckOutcome, type ConfigOption, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { BrowserCheck, RenderModeValue, SearchCheck, WebConfigValue, WebMachine } from '../shared/index.ts';

/** web's config. */
export type WebConfig = WebConfigValue;
/** What the machine sets for each field left out. */
export type WebMachineValue = Infer<typeof WebMachine>;

/** Every field left out: the machine's settings apply. */
export const EMPTY_CONFIG: WebConfig = {};

/** What the machine sets when its `machine` action can't be read (web's own defaults, `server/env.ts`). */
export const MACHINE_DEFAULTS: WebMachineValue = { searchKey: false, render: 'auto', allowPrivate: false, maxBytes: 20 * 1024 * 1024, timeout: 30_000, chrome: null };

/** A field set, or left out (undefined, or a blank key) for the machine's setting. */
export function withField<K extends keyof WebConfig>(config: WebConfig, key: K, value: WebConfig[K] | undefined): WebConfig {
  const { [key]: _old, ...rest } = config;
  return value === undefined || value === '' ? rest : { ...rest, [key]: value };
}

/** Where a render choice stands: `machine` when the config leaves it out. */
export type RenderChoice = RenderModeValue | 'machine';

/** When pages run in the headless browser, in words; the first follows the machine's setting. */
export function renderOptions(machine: WebMachineValue): ConfigOption[] {
  const words: Record<RenderModeValue, string> = { auto: 'when they look built by scripts', always: 'always', never: 'never' };
  return [
    { value: 'machine', label: 'As the machine says', about: `Left to WEB_RENDER where web runs: now ${words[machine.render]}.` },
    { value: 'auto', label: 'When needed', about: 'A page that looks built by scripts (little text, an app shell) is read again in the browser. Best for most hubs.' },
    { value: 'always', label: 'Always', about: 'Every page runs in the browser first: slower, and more pages read whole.' },
    { value: 'never', label: 'Never', about: 'Pages are only fetched, never run. Fastest; pages built by scripts may read empty.' },
  ];
}

/** The problems to fix before saving: a key with no spaces in it, a page time of a second or more. */
export function webProblems(config: WebConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  if (config.tavilyKey !== undefined && config.tavilyKey !== SECRET_KEPT && /\s/u.test(config.tavilyKey.trim())) { out['tavilyKey'] = ['A Tavily key has no spaces in it: copy it again from tavily.com.']; }
  if (config.timeout !== undefined && config.timeout < 1_000) { out['timeout'] = ['At least a second: pages can’t be read faster than that.']; }
  return out;
}

/** A test search's answer in words; no key at all is a sign-in to make. */
export function searchOutcome(answer: Infer<typeof SearchCheck>): CheckOutcome {
  const whose = answer.source === 'machine' ? 'the key set on the machine' : 'this key';
  if (answer.ok) {
    const first = answer.first === undefined ? '' : ` First: “${answer.first}”.`;
    return { ok: true, title: `Search works, with ${whose}`, detail: `Tavily answered with ${String(answer.results)} ${answer.results === 1 ? 'result' : 'results'}.${first} The test used one credit.` };
  }
  if (answer.source === 'none') { return { ok: false, status: 'needs-sign-in', label: 'Needs a key', title: 'No Tavily key yet', detail: answer.problem }; }
  return { ok: false, title: `Tavily refused ${whose}`, detail: answer.problem };
}

/** A browser check's answer in words. */
export function browserOutcome(answer: Infer<typeof BrowserCheck>): CheckOutcome {
  const seconds = `${(answer.took / 1_000).toFixed(1)} s`;
  return answer.ok
    ? { ok: true, title: 'The browser works', detail: `It started and drew a page in ${seconds}, with ${answer.chrome}.` }
    : { ok: false, title: 'The browser didn’t start', detail: `${answer.problem ?? 'It gave no reason.'} It tried ${answer.chrome}: set WEB_CHROME where web runs to use another Chrome.` };
}

/** Where a Tavily key is made. */
export const TAVILY_KEYS = 'https://app.tavily.com/home';
