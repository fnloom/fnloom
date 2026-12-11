/**
 * A system's own config component (build 7, `Manifest.configComponent`): a Vue component its client build exports by
 * name, drawn on the review, system and pairing pages instead of or beside the gin form. Each build is imported once
 * (by its URL, which carries its hash), after the chat's Vue and SDK are shared with it; its default export (the
 * system's renderers) is registered too, so the component's `client` can send the system's actions.
 *
 * The component gets `ConfigViewProps` and emits `change` with a new value; the page saves it, and the hub still
 * checks it against the config type. Its `system` sends the actions its contract lets a config page send
 * (`configComponent.actions`) through the hub's `configAction`, answered at once, before the system has a config.
 *
 * A build runs as the admin looking at it, so one is imported only once an admin approved it (`SystemReview.clientApproved`:
 * the system went live, or the change to its build was approved); until then the page says so, and the hub would not
 * serve it anyway.
 */
import type { ClientAssets, ConfigComponentDecl, GinTypeDef, InstanceName, ItemRef, Json, SystemName, SystemReview } from '@fnloom/core';
import type { ContractShape, SystemClient } from '@fnloom/sdk';
import { isClientModule, type ClientRuntime } from '@fnloom/sdk/client';
import { markRaw, type Component } from 'vue';
import type { AdminApi } from '../api.ts';
import { clientFileUrl } from '../logic/review.ts';

/** What a system's config component is given. */
export interface ConfigViewProps {
  /** The config as saved now; undefined before one is set. */
  readonly config: Json | undefined;
  /** The config's gin type. */
  readonly type: GinTypeDef;
  /** The problems gin finds with a value (none when it fits); the hub checks again when it is saved. */
  readonly validate: (value: Json) => Promise<string[]>;
  /** The system's client, for live checks such as trying a connection (its config actions). */
  readonly system: SystemClient<ContractShape>;
  /** Hand the edited config to the page (a component may also emit `change`). */
  readonly change: (value: Json) => void;
}

/** Where a system's config component is: its client build, the export the contract names, and whether it may load. */
export interface ConfigComponentRef {
  readonly system: SystemName;
  readonly client: Pick<ClientAssets, 'hash' | 'entry'>;
  readonly decl: ConfigComponentDecl;
  /** Whether an admin approved this build; an unapproved one is never imported. */
  readonly approved: boolean;
  /**
   * Why it isn't loaded, when it isn't approved: it waits for review (`pending`: in the review's pending changes), or an
   * admin switched off its client build or config component (`parts`, which turning it on switches back on).
   */
  readonly blocked?: { readonly why: 'review'; readonly pending: boolean } | { readonly why: 'off'; readonly parts: readonly ItemRef[] } | undefined;
}

/** What a page shows in place of a config component whose build isn't approved yet. */
export const UNAPPROVED_CONFIG = 'Its settings page loads once you approve it.';

/** What a page shows in place of a config component whose client build or config component is switched off. */
export const SWITCHED_OFF_CONFIG = 'Its settings page is switched off.';

/** The switchable parts a system's own settings page needs: its client build, and its config component when it names one. */
export function configParts(system: SystemName, withComponent: boolean): ItemRef[] {
  return [
    { section: 'components', name: `${system}: client build` },
    ...(withComponent ? [{ section: 'components' as const, name: `${system}: config component` }] : []),
  ];
}

/** One of a system's config actions sent to the hub (`configAction`): its result, as JSON. */
export type SendConfigAction = (call: { readonly system: SystemName; readonly action: string; readonly input: Json; readonly instance?: InstanceName | undefined }) => Promise<Json>;

/**
 * What loading needs: importing a build, sharing the app's modules first, the runtime its renderers join, and sending
 * a config action to the hub.
 */
export interface ConfigComponentDeps {
  readonly import: (url: string) => Promise<unknown>;
  readonly share: () => Promise<void>;
  readonly runtime: Pick<ClientRuntime, 'register' | 'configClient'>;
  readonly act: SendConfigAction;
}

/** Whether a value can be drawn as a Vue component: a component's options object or a function. */
function isComponent(value: unknown): value is Component {
  return typeof value === 'function' || (typeof value === 'object' && value !== null);
}

/** Systems' config components, each build imported once. */
export class ConfigComponents {
  readonly #deps: ConfigComponentDeps;
  readonly #builds = new Map<string, Promise<Readonly<Record<string, unknown>>>>();
  #shared: Promise<void> | undefined;

  constructor(deps: ConfigComponentDeps) {
    this.#deps = deps;
    // passed to components as a prop: never wrapped in a reactive proxy, which can't reach its private fields
    markRaw(this);
  }

  /** The component a contract names, or a readable error when its build doesn't export it. */
  async load(ref: ConfigComponentRef): Promise<Component> {
    if (!ref.approved) { throw new Error(UNAPPROVED_CONFIG); }
    const exports = await this.#build(clientFileUrl(ref.system, ref.client));
    // a named export, or the one its client module registers (`client(contract, { configs })`)
    const main = exports['default'];
    const component = exports[ref.decl.component] ?? (isClientModule(main) ? main.renderers.configs?.[ref.decl.component] : undefined);
    if (!isComponent(component)) { throw new Error(`${ref.system}'s client build has no config component named ${ref.decl.component}.`); }
    return component;
  }

  /** What a system's component calls back into the system with (an instance's, when it is that instance's config). */
  client(system: SystemName, instance?: InstanceName): SystemClient<ContractShape> {
    return this.#deps.runtime.configClient(system, (action, input) => this.#deps.act({ system, action, input, instance }));
  }

  #build(url: string): Promise<Readonly<Record<string, unknown>>> {
    const known = this.#builds.get(url);
    if (known !== undefined) { return known; }
    const loading = this.#import(url);
    this.#builds.set(url, loading);
    loading.catch(() => { this.#builds.delete(url); });
    return loading;
  }

  async #import(url: string): Promise<Readonly<Record<string, unknown>>> {
    this.#shared ??= this.#deps.share();
    await this.#shared;
    const loaded = await this.#deps.import(url);
    if (typeof loaded !== 'object' || loaded === null) { throw new Error(`${url} is not a module.`); }
    const exports: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(loaded));
    const main = exports['default'];
    if (isClientModule(main)) { this.#deps.runtime.register(main); }
    return exports;
  }
}

/** The app's loader, one per set of stores (made the first time a page asks). */
const LOADERS = new WeakMap<object, ConfigComponents>();

/** The config components loader of the app whose chat renderers `chat` holds, sending config actions with `act`. */
export function configComponentsOf(chat: { readonly renderers: { readonly runtime: ClientRuntime } }, act: SendConfigAction): ConfigComponents {
  const known = LOADERS.get(chat);
  if (known !== undefined) { return known; }
  const made = new ConfigComponents({
    import: async (url) => { const loaded: unknown = await import(/* @vite-ignore */ url); return loaded; },
    share: async () => { (await import('../../chat/shared.ts')).shareChatModules(); },
    runtime: chat.renderers.runtime,
    act,
  });
  LOADERS.set(chat, made);
  return made;
}

/** Config actions sent with the admin's `configAction` caller. */
export function configActionSender(api: Pick<AdminApi, 'configAction'>): SendConfigAction {
  return async ({ system, action, input, instance }) => (await api.configAction.call({ system, action, input, ...(instance === undefined ? {} : { instance }) })).result;
}

/**
 * Where a reviewed contract's own config component is, when it names one and ships a client build. It loads once its
 * build is approved and neither its build nor its config component is switched off or waits for review; otherwise
 * `blocked` says which.
 */
export function configTarget(review: Pick<SystemReview, 'manifest' | 'clientApproved'> & Partial<Pick<SystemReview, 'off' | 'held' | 'pending'>>): ConfigComponentRef | undefined {
  const { name, client, configComponent } = review.manifest;
  if (client === undefined || configComponent === undefined) { return undefined; }
  const key = (item: ItemRef): string => `${item.section}:${item.name}`;
  const held = new Set((review.held ?? []).map(key));
  const off = new Set((review.off ?? []).map(key));
  const parts = configParts(name, true);
  const switchedOff = parts.filter((part) => off.has(key(part)) && !held.has(key(part)));
  const waiting = parts.some((part) => held.has(key(part)));
  const ref = { system: name, client, decl: configComponent };
  if (switchedOff.length > 0) { return { ...ref, approved: false, blocked: { why: 'off', parts: switchedOff } }; }
  if (review.clientApproved === true && !waiting) { return { ...ref, approved: true }; }
  return { ...ref, approved: false, blocked: { why: 'review', pending: waiting || review.pending !== undefined } };
}
