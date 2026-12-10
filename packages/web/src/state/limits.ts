/**
 * Limits as the app uses them (`core/limits.ts`): the admin's ceilings (each limit dialog's range), changing a turn's
 * or subagent's limit from where it shows (and carrying on), asking the admins for more, and subagents' views for
 * their cards, their opened chats and the chat list.
 */
import { effectiveLimits, LIMITS_DEFAULT, type ChangeLimitBody, type EffectiveLimits, type ChangeLimitResult, type LimitHit, type LimitSettings, type LimitSettingsView, type RunId, type SessionId, type SubagentChat, type SubagentView } from '@fnloom/core';
import { computed, shallowRef } from 'vue';
import type { LimitsApi } from '../api/limits.ts';
import { Task, type Outcome } from './loaded.ts';

/** Limits for everyone signed in, and the admin's settings. */
export class LimitsStore {
  readonly #api: LimitsApi;
  /** What the hub said; undefined until it answers. */
  readonly view = shallowRef<LimitSettingsView | undefined>(undefined);
  /** The settings in use (the defaults until the hub answers). */
  readonly settings = computed<LimitSettings>(() => this.view.value?.value ?? LIMITS_DEFAULT);
  /** Every default and ceiling in force, with where each comes from (no ceilings and the built-in defaults until the hub answers). */
  readonly effective = computed<EffectiveLimits>(() => this.view.value?.effective ?? effectiveLimits(LIMITS_DEFAULT));
  readonly saving = new Task();
  readonly changing = new Task();

  constructor(api: LimitsApi) {
    this.#api = api;
  }

  /** Ask the hub for the settings; a failure keeps the defaults. */
  async load(): Promise<void> {
    try {
      this.view.value = await this.#api.limitSettings.call({});
    } catch {
      // the defaults stand in
    }
  }

  /** Set the ceilings and defaults (admins). */
  async set(value: LimitSettings): Promise<Outcome<LimitSettingsView>> {
    const outcome = await this.saving.run(() => this.#api.setLimitSettings.call({ value }), "Couldn't save the limits.");
    if (outcome.ok) { this.view.value = outcome.value; }
    return outcome;
  }

  /** Raise a limit (and, with `carryOn`, carry on at once). */
  change(body: ChangeLimitBody): Promise<Outcome<ChangeLimitResult>> {
    return this.changing.run(() => this.#api.changeLimit.call(body), "Couldn't change the limit.");
  }

  /** Ask the admins for more room on a limit; how many were asked. */
  request(limit: LimitHit, note?: string): Promise<Outcome<{ asked: number }>> {
    return this.changing.run(() => this.#api.requestLimit.call({ limit, ...(note === undefined ? {} : { note }) }), "Couldn't send the request.");
  }

  /** A subagent as its card and opened chat show it; undefined when it can't be read. */
  async subagent(at: { run?: RunId; session?: SessionId }): Promise<SubagentView | undefined> {
    try {
      return await this.#api.subagentView.call(at);
    } catch {
      return undefined;
    }
  }

  /** The person's subagent chats (or one chat's); empty when they can't be read. */
  async subagentChats(parent?: SessionId): Promise<readonly SubagentChat[]> {
    try {
      return await this.#api.subagentChats.call(parent === undefined ? {} : { parent });
    } catch {
      return [];
    }
  }

  /** The person's subagent chats, for the chat list (each under the chat that started it). */
  readonly subagentList = shallowRef<readonly SubagentChat[]>([]);

  /** Read the person's subagent chats again (the chat list shows them under their chats). */
  async loadSubagentChats(): Promise<void> {
    this.subagentList.value = await this.subagentChats();
  }

  /** Forget the settings on sign-out. */
  clear(): void {
    this.view.value = undefined;
    this.subagentList.value = [];
  }
}
