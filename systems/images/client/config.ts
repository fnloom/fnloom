/**
 * The images config page's logic (`ImagesConfig.vue`): when a picture call asks the person first (the usual limit,
 * always, or a limit of the admin's), the problems to fix before saving, and what pricing the image models found,
 * each model's price set against the limit, in words.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { CheckOutcome, ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { DEFAULT_ASK_OVER, type ImagesContract, type ModelPricesValue } from '../shared/index.ts';

/** The images system's config. */
export type ImagesConfigValue = ConfigOf<ImagesContract['defs']>;

/** The config a first run starts from: the usual limit. */
export const EMPTY_CONFIG: ImagesConfigValue = {};

/** The most a limit may be (the config type's). */
export const MOST_ASK_OVER = 1000;

/** How spending is asked about: the usual limit, before every picture, or over a limit of the admin's. */
export type SpendChoice = 'usual' | 'always' | 'over';

/** Which a config says. */
export function spendChoice(config: ImagesConfigValue): SpendChoice {
  if (config.askOver === undefined) { return 'usual'; }
  return config.askOver === 0 ? 'always' : 'over';
}

/** Dollars as people read them: `$0.25`, `$1`, `$0.004`. */
export function money(dollars: number): string {
  if (dollars === 0) { return '$0'; }
  if (dollars < 0.01) { return `$${dollars.toFixed(3)}`; }
  return Number.isInteger(dollars) ? `$${String(dollars)}` : `$${dollars.toFixed(2)}`;
}

/** The three choices, in words. */
export const SPEND_OPTIONS: readonly ConfigOption[] = [
  { value: 'usual', label: `Ask when a picture costs over ${money(DEFAULT_ASK_OVER)}`, about: 'The usual limit: everyday pictures are made at once; a costly one (big, high quality, several at once) waits for a yes.' },
  { value: 'over', label: 'Ask over a limit I choose', about: 'Pictures that cost more than your limit wait for the person to say yes; cheaper ones are made at once.' },
  { value: 'always', label: 'Ask before every picture', about: 'Every picture call says what it will cost and waits for a yes, however cheap.' },
];

/** The limit a config works with. */
export function limitOf(config: ImagesConfigValue): number {
  return config.askOver ?? DEFAULT_ASK_OVER;
}

/** The problems to fix before saving, by field path: a limit from a cent to $1000. */
export function imagesProblems(config: ImagesConfigValue): ConfigProblems {
  const over = config.askOver;
  if (over === undefined || over === 0) { return {}; }
  if (!Number.isFinite(over) || over < 0) { return { askOver: ['Type an amount in dollars, such as 0.50.'] }; }
  if (over > MOST_ASK_OVER) { return { askOver: [`At most ${money(MOST_ASK_OVER)}.`] }; }
  return {};
}

/** Whether a picture at this price waits for a yes under this limit (0 asks before every one). */
export function asksFirst(cost: number, limit: number): boolean {
  return limit === 0 || cost > limit;
}

/** What pricing the models found, for the Check row. */
export function pricesOutcome(prices: ModelPricesValue): CheckOutcome {
  const priced = prices.items.filter((item) => item.cost !== undefined);
  if (prices.items.length === 0) {
    return { ok: false, title: 'No image models yet', detail: 'Add a provider that makes pictures (OpenAI, Google, Replicate…) under Admin › Models, then choose one for the image role.', status: 'off', label: 'No models' };
  }
  const pick = prices.items.find((item) => item.role);
  if (priced.length === 0) { return { ok: false, title: 'The image models couldn’t be priced', detail: prices.items[0]?.problem, status: 'error' }; }
  const count = `${String(prices.items.length)} image ${prices.items.length === 1 ? 'model' : 'models'}`;
  return {
    ok: true,
    title: pick?.cost === undefined ? count : `${count}; the usual one costs about ${money(pick.cost)} a picture`,
    detail: pick === undefined ? 'No model is chosen for the image role, so each call names its model.' : 'Priced for one medium-quality square picture.',
  };
}

/** What a mask use means for an edit, in words. */
export function maskWords(mask: ModelPricesValue['items'][number]['mask']): string {
  switch (mask) {
    case 'real': return 'keeps edits inside the painted area';
    case 'described': return 'edits may spill past the painted area';
    case 'dropped': case 'none': return 'can’t limit an edit to an area';
    case undefined: return '';
  }
}
