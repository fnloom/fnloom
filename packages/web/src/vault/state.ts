/**
 * The Vault as the web works with it: the entries the person may see (`list`), one entry (`get`), the set form
 * (`set`: the value goes to the hub once and is never kept here or sent back), clearing, rules and hosts (`share`),
 * removing, the audit (`uses`) and the audited reveal (`reveal`), and how a fn's needs stand (`fnNeeds`). Each answers
 * its value or why not, in plain words. The entry a page shows and its audit are `Loaded` (`open`): a newer open wins over
 * an older one, so a slow answer for one entry never lands on another's page.
 */
import type { Json, QualifiedName, VaultDeclare, VaultEntryView, VaultList, VaultListQuery, VaultNeedState, VaultShare, VaultTarget, VaultUsesPage, VaultUseView } from '@fnloom/core';
import { Loaded } from '../state/loaded.ts';
import { problemText } from '../state/problems.ts';
import type { VaultApi } from './api.ts';

/** Something asked of the hub: its answer, or why not in plain words. */
export type VaultOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

/** The Vault's store. */
export class VaultStore {
  readonly #api: VaultApi;
  /** The entry the entry page shows (`open`). */
  readonly entry = new Loaded<VaultEntryView>();
  /** Its audit, when the person may manage it; empty otherwise. */
  readonly audit = new Loaded<readonly VaultUseView[]>();
  #opened = 0;

  constructor(api: VaultApi) {
    this.#api = api;
  }

  async #ask<T>(work: () => Promise<T>, failure: string): Promise<VaultOutcome<T>> {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      return { ok: false, problem: problemText(error, failure) };
    }
  }

  list(query: VaultListQuery = {}): Promise<VaultOutcome<VaultList>> {
    return this.#ask(() => this.#api.vaultList.call(query), 'Couldn\'t load the vault.');
  }

  /**
   * Show an entry: it, then its audit when the person may manage it. Another entry than the one shown starts from
   * nothing (none of the last one's values or audit stay while it loads); `quiet` reloads the same entry in place.
   * A newer open wins: an older one's answers are dropped.
   */
  async open(name: string, quiet = false): Promise<void> {
    const opened = ++this.#opened;
    if (!quiet || this.entry.value.value?.name !== name) {
      this.entry.reset();
      this.audit.reset();
    }
    await this.entry.load(() => this.#api.vaultGet.call({ name }), `Couldn't open ${name}.`, quiet);
    if (opened !== this.#opened) { return; }
    const shown = this.entry.value.value;
    if (shown === undefined || !shown.mayManage) { this.audit.reset(); return; }
    await this.audit.load(async () => (await this.#api.vaultUses.call({ name, limit: 50 })).items, `Couldn't load ${name}'s audit.`, true);
  }

  /** The entry page is gone: nothing of the entry stays in memory, and answers still on their way are dropped. */
  close(): void {
    this.#opened++;
    this.entry.reset();
    this.audit.reset();
  }

  get(name: string): Promise<VaultOutcome<VaultEntryView>> {
    return this.#ask(() => this.#api.vaultGet.call({ name }), `Couldn't open ${name}.`);
  }

  declare(input: VaultDeclare): Promise<VaultOutcome<VaultEntryView>> {
    return this.#ask(() => this.#api.vaultDeclare.call(input), `Couldn't add ${input.name}.`);
  }

  /** Send a value from the set form; the answer is the entry as it is now, never the value. */
  set(name: string, target: VaultTarget, value: Json): Promise<VaultOutcome<VaultEntryView>> {
    return this.#ask(() => this.#api.vaultSet.call({ name, target, value }), `Couldn't set ${name}.`);
  }

  clear(name: string, target: VaultTarget): Promise<VaultOutcome<VaultEntryView>> {
    return this.#ask(() => this.#api.vaultClear.call({ name, target }), `Couldn't clear ${name}.`);
  }

  share(input: VaultShare): Promise<VaultOutcome<VaultEntryView>> {
    return this.#ask(() => this.#api.vaultShare.call(input), `Couldn't change ${input.name}.`);
  }

  /** An admin allows a host a fn asked for (added to the entry's hosts) or refuses it. */
  decideHost(name: string, host: string, allow: boolean): Promise<VaultOutcome<VaultEntryView>> {
    return this.#ask(() => this.#api.vaultHostDecide.call({ name, host, allow }), `Couldn't ${allow ? 'allow' : 'refuse'} ${host}.`);
  }

  remove(name: string, force = false): Promise<VaultOutcome<boolean>> {
    return this.#ask(async () => (await this.#api.vaultRemove.call({ name, force })).removed, `Couldn't remove ${name}.`);
  }

  uses(name: string, cursor?: string): Promise<VaultOutcome<VaultUsesPage>> {
    return this.#ask(() => this.#api.vaultUses.call({ name, limit: 50, ...(cursor === undefined ? {} : { cursor }) }), `Couldn't load ${name}'s audit.`);
  }

  /** The audited reveal: the value, after the hub wrote the audit row and told the owner. */
  reveal(name: string, target: VaultTarget): Promise<VaultOutcome<Json>> {
    return this.#ask(async () => (await this.#api.vaultReveal.call({ name, target })).value, `Couldn't reveal ${name}.`);
  }

  fnNeeds(fn: QualifiedName): Promise<VaultOutcome<VaultNeedState[]>> {
    return this.#ask(() => this.#api.vaultFnNeeds.call({ fn }), `Couldn't read what ${fn} needs.`);
  }
}
