/**
 * What a system's admin page (`area: 'admin'`) draws with besides the page host (`APP_PARTS`, which the app provides
 * under every system page): the app's form and admin parts (tabs, a segmented control, a switch, a chip input, an
 * icon button, a card, the admin pages' fn list, facts and the confirm dialog), links to the app's own places (a fn's
 * page, an instance, a connections page, the resource browser, a context item) and file sizes as the app writes them.
 * Kept beside `PageHost` rather than in it, so a page's host and its fakes stay as they are; a page reads it with
 * `inject(APP_PARTS)` (`useAppParts` in `@fnloom/sdk/client-ui`).
 */
import type { FnRecord, QualifiedName } from '@fnloom/core';
import type { Component, InjectionKey } from 'vue';

/** One tab of the app's tabs: its value, its words, and a count after them (hidden when 0). */
export interface TabChoice {
  readonly value: string;
  readonly label: string;
  readonly count?: number;
}
/** Props of the app's tabs (`v-model` is the chosen tab's value); the page binds it to its URL (`host.query.bind`). */
// types, not interfaces: the app's tabs, segmented control and chip input are generic, as its select is
export type TabsProps = { modelValue: string; tabs: readonly TabChoice[]; label: string };
/** One choice of the app's segmented control. */
export interface SegmentChoice {
  readonly value: string;
  readonly label: string;
}
/** Props of the app's segmented control: a few choices side by side (`v-model` is the chosen value). */
export type SegmentedProps = { modelValue: string; options: readonly SegmentChoice[]; label: string };
/** Props of the app's on/off switch (`v-model`), its label and a line about it. */
export interface SwitchProps { modelValue: boolean; label: string; description?: string; disabled?: boolean; hideLabel?: boolean }
/**
 * Props of the app's chip input: a short list of words typed into one box (`v-model`), each a removable chip; Enter
 * or a comma adds what `read` accepts, else `refusal` shows.
 */
export type ChipInputProps = { modelValue: readonly string[]; label: string; placeholder?: string; hint?: string; read: (text: string) => string | undefined; refusal?: string; testid?: string };
/**
 * Props of the app's people picker: the hub's people and groups searched by name as you type, each picked one a chip
 * with their name (struck through when they are gone); the values (`v-model`) stay their actor ids (`act_…`). `kinds`
 * says which it offers (both by default), `max` 1 makes it pick one. Its list is the hub's people as admins see them,
 * so it is drawn on admin pages (a config page) only.
 */
export type PeoplePickerProps = {
  modelValue: readonly string[]; label: string; kinds?: readonly ('person' | 'group')[]; max?: number; placeholder?: string; hint?: string; error?: string; hideLabel?: boolean; testid?: string;
};
/** Props of the app's icon-only button (`@click`); `label` is its name and tooltip, `icon` from the app's icon set. */
export interface IconButtonProps { icon: string; label: string; size?: 'sm' | 'md'; disabled?: boolean }
/** Props of the app's card: a surface with an optional title and subtitle (slots: the body, `actions`, `footer`). */
export interface CardProps { title?: string; subtitle?: string; interactive?: boolean; compact?: boolean; flat?: boolean; flush?: boolean }
/**
 * Props of the app's list of fns, as a system's admin page shows them: what each does, its version, whether it can be
 * used now, its tags and how its runs have gone; its name opens the app's fn modal and its numbers its runs.
 */
export interface FnListProps { fns: readonly FnRecord[] }
/** One fact as a label and value (a URL, a sign-in, a limit); a value that is code is drawn as code, `title` on hover. */
export interface FactItem {
  readonly label: string;
  readonly value: string;
  readonly title?: string | undefined;
  readonly code?: boolean | undefined;
}
/** Props of the admin pages' facts: label and value pairs in two columns. */
export interface FactsProps { facts: readonly FactItem[]; testid: string }
/** Props of the app's ask before something that can't be taken back (`v-model:open`, `@confirm`): what happens, and its button. */
export interface ConfirmProps { open: boolean; title: string; body: string; confirm: string; busy?: boolean; danger?: boolean }
/**
 * Props of the app's sign-in setting for one provider (`google`, `microsoft`, `dropbox`, `github`, `gitlab`, `zendesk`), as
 * Settings › Hub › Sign-in apps draws it: through fnloom.com or the hub's own OAuth app (its client id and secret, a
 * self-hosted server's address, a Microsoft directory), the redirect URL to register, and what signs in to it. A
 * system's config page shows it beside its own settings; it is a hub setting shared by every system that signs in to
 * the provider, so it saves on its own (admins only), never with the page's Save.
 */
export interface SignInAppProps { provider: string; testid?: string }

/** The app's form and admin parts, as `AppParts.components`. */
export interface AppPartComponents {
  readonly Tabs: Component<TabsProps>;
  readonly Segmented: Component<SegmentedProps>;
  readonly Switch: Component<SwitchProps>;
  readonly ChipInput: Component<ChipInputProps>;
  readonly IconButton: Component<IconButtonProps>;
  readonly Card: Component<CardProps>;
  /** The admin pages' list of fns (a system's, an instance's), each opening the fn modal and its runs. */
  readonly FnList: Component<FnListProps>;
  /** Facts as label and value pairs (a service's URL, sign-in, limits). */
  readonly Facts: Component<FactsProps>;
  /** The ask before something that can't be taken back. */
  readonly Confirm: Component<ConfirmProps>;
  /** The hub's people and groups, picked by name (admin pages only: it lists the hub's people). */
  readonly People: Component<PeoplePickerProps>;
  /** One provider's sign-in setting (fnloom.com or the hub's own OAuth app), saved on its own; for config pages. */
  readonly SignInApp: Component<SignInAppProps>;
}

/**
 * One of the app's own places a page links to (`AppParts.href`, `AppParts.go`): a fn's admin page, an instance's admin
 * page, a system's connections page, the resource browser under a root, or a context item.
 */
export type AppPlace =
  | { readonly fn: QualifiedName }
  | { readonly instance: { readonly system: string; readonly instance: string } }
  | { readonly connect: string }
  | { readonly resources: { readonly under: string } }
  | { readonly context: QualifiedName };

/** What the app gives a system page beside its host: its admin parts, links to its own places, and sizes in words. */
export interface AppParts {
  readonly components: AppPartComponents;
  /** The URL of one of the app's own places, for an `<a href>`. */
  href(to: AppPlace): string;
  /** Go to one of the app's own places. */
  go(to: AppPlace): void;
  /** A size, as the app writes file sizes ("512 B", "2.0 MB"). */
  bytes(count: number): string;
}

/** Where the app provides `AppParts` under a system page. */
export const APP_PARTS: InjectionKey<AppParts> = Symbol.for('harness.appParts');
