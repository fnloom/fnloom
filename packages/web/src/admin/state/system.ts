/**
 * One system on its admin page: its record (status live from the user channel), its fns, its config (saved only when
 * valid for its config type; the hub's problems come back as sentences), turning its functions, renderers and context on
 * and off, and each fn by itself (shown at once, put back if the hub refuses), the lifecycle actions, and the installed system's output, live
 * while the page is open.
 */
import type { FnRecord, ImportReport, Json, QualifiedName, SystemEnabled, SystemName, SystemView, UserEvent } from '@fnloom/core';
import { ref, shallowRef } from 'vue';
import type { UserEvents } from '../../api/notifications.ts';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi, SystemLogEvents } from '../api.ts';
import { outputFits, type OutputLine, type SystemLogsQuery } from '@fnloom/core';
import type { SystemAction } from '../logic/systems.ts';

type SystemApi = Pick<AdminApi,
  'system' | 'systemFns' | 'systemLogs' | 'configureSystem' | 'enableSystem' | 'switchItem' | 'startSystem' | 'stopSystem' | 'restartSystem' | 'upgradeSystem' | 'reimport' | 'removeSystem'>;

/** How many output lines are read at a time, and kept on the page until older ones are asked for. */
export const LOG_LINES = 1_000;
/** The most output lines kept on the page once older ones are shown. */
export const LOG_LINES_MOST = 10_000;

/** What the output is narrowed to. */
export type LogFilter = Pick<SystemLogsQuery, 'level' | 'text' | 'instance'>;

/** Why a restart from the admin pages happened, as the hub (and a hosted system's host) records it. */
export const RESTART_REASON = 'Restarted by an admin from its page';

/** What saving a config came to. */
export type ConfigResult = { readonly ok: true; readonly version: number } | { readonly ok: false; readonly problems: readonly string[] };

/** What an action came to: the reimport's report, the upgrade's versions, or nothing to say. */
export type ActionOutcome = { readonly kind: 'reimport'; readonly report: ImportReport } | { readonly kind: 'upgrade'; readonly from: string; readonly to: string } | { readonly kind: 'done' };

/** One system's page. */
export class SystemStore {
  readonly #api: SystemApi;
  readonly #events: UserEvents;
  readonly #logEvents: SystemLogEvents;
  #stopEvents: (() => void) | undefined;
  #stopLogs: (() => void) | undefined;

  readonly name = ref<SystemName | undefined>(undefined);
  readonly view = new Loaded<SystemView>();
  readonly fns = new Loaded<readonly FnRecord[]>();
  readonly logs = new Loaded<readonly OutputLine[]>();
  readonly logFilter = shallowRef<LogFilter>({});
  /** Whether lines from before the ones shown may be saved. */
  readonly logsBefore = ref(false);
  readonly readingLogs = new Task();
  readonly config = new Task();
  readonly enabling = new Task();
  /** Switching one fn. */
  readonly switching = new Task();
  readonly action = new Task();
  /** The action running now. */
  readonly acting = shallowRef<SystemAction | undefined>(undefined);

  constructor(api: SystemApi, events: UserEvents, logEvents: SystemLogEvents) {
    this.#api = api;
    this.#events = events;
    this.#logEvents = logEvents;
  }

  /** Show a system: fetch its record, and follow its status. */
  async open(name: SystemName): Promise<void> {
    if (this.name.value !== name) {
      this.close();
      this.name.value = name;
    }
    this.#stopEvents ??= this.#events((event) => { this.#onEvent(event); });
    await this.view.load(() => this.#api.system.call({ system: name }), "Couldn't load this system.", this.view.value.value?.name === name);
  }

  /** Stop following, and forget what was shown. */
  close(): void {
    this.#stopEvents?.();
    this.#stopEvents = undefined;
    this.unfollowLogs();
    this.name.value = undefined;
    this.view.reset();
    this.fns.reset();
    this.logs.reset();
    this.logFilter.value = {};
    this.logsBefore.value = false;
  }

  async loadFns(): Promise<void> {
    const name = this.name.value;
    if (name === undefined) { return; }
    await this.fns.load(() => this.#api.systemFns.call({ system: name }), "Couldn't load this system's fns.");
  }

  /**
   * Turn one fn on or off by itself: shown at once, put back if the hub refuses. The fns are read again after, since
   * whether each can be used (and what depends on it) follows the switch.
   */
  /** A fn of the list was switched elsewhere (its modal): show it so. */
  fnSwitched(name: QualifiedName, on: boolean): void {
    const fns = this.fns.value.value;
    if (fns !== undefined) { this.fns.set(fns.map((fn) => (fn.name === name ? { ...fn, disabled: !on } : fn))); }
  }

  async switchFn(name: QualifiedName, on: boolean): Promise<boolean> {
    this.fnSwitched(name, on);
    const result = await this.switching.run(() => this.#api.switchItem.call({ section: 'fns', name, on }), "Couldn't switch that.");
    if (!result.ok) { this.fnSwitched(name, !on); return false; }
    const system = this.name.value;
    if (system !== undefined) { await this.fns.load(() => this.#api.systemFns.call({ system }), "Couldn't load this system's fns.", true); }
    return true;
  }

  /** Fetch the end of the output, narrowed, and add new lines that fit as they come. */
  async followLogs(filter: LogFilter = this.logFilter.value): Promise<void> {
    const name = this.name.value;
    if (name === undefined) { return; }
    this.logFilter.value = filter;
    this.#stopLogs ??= this.#logEvents(name, (line) => {
      if (!outputFits(line, this.logFilter.value)) { return; }
      const lines = this.logs.value.value ?? [];
      this.logs.set([...lines, line].slice(lines.length > LOG_LINES ? -LOG_LINES_MOST : -LOG_LINES));
    });
    await this.logs.load(() => this.#api.systemLogs.call({ system: name, limit: LOG_LINES, ...filter }), "Couldn't load this system's output.");
    this.logsBefore.value = (this.logs.value.value?.length ?? 0) >= LOG_LINES;
  }

  /** Read the lines before the ones shown. */
  async olderLogs(): Promise<void> {
    const name = this.name.value;
    const first = this.logs.value.value?.[0];
    if (name === undefined || first === undefined) { return; }
    const filter = this.logFilter.value;
    const result = await this.readingLogs.run(() => this.#api.systemLogs.call({ system: name, limit: LOG_LINES, ...filter, until: first.at }), "Couldn't load older output.");
    // another system or filter was picked meanwhile
    if (!result.ok || this.name.value !== name || this.logFilter.value !== filter) { return; }
    const all = [...result.value, ...(this.logs.value.value ?? [])];
    this.logs.set(all);
    this.logsBefore.value = result.value.length >= LOG_LINES && all.length < LOG_LINES_MOST;
  }

  unfollowLogs(): void {
    this.#stopLogs?.();
    this.#stopLogs = undefined;
  }

  /** Save a config. The hub refuses one that isn't valid for the system's config type, and says why. */
  async configure(config: Json): Promise<ConfigResult> {
    const name = this.name.value;
    if (name === undefined) { return { ok: false, problems: ['No system is open.'] }; }
    const result = await this.config.run(() => this.#api.configureSystem.call({ system: name, config }), "Couldn't save the config.");
    if (!result.ok) { return { ok: false, problems: [result.problem] }; }
    if ('problems' in result.value) { return { ok: false, problems: result.value.problems }; }
    void this.open(name);
    return { ok: true, version: result.value.version };
  }

  /** Turn its functions, renderers or context on or off: shown at once, put back if the hub refuses. */
  async enable(part: keyof SystemEnabled, on: boolean): Promise<boolean> {
    const name = this.name.value;
    const view = this.view.value.value;
    if (name === undefined || view === undefined) { return false; }
    this.view.set({ ...view, enabled: { ...view.enabled, [part]: on } });
    const result = await this.enabling.run(() => this.#api.enableSystem.call({ system: name, [part]: on }), "Couldn't change that.");
    const now = this.view.value.value;
    if (now === undefined) { return result.ok; }
    this.view.set({ ...now, enabled: result.ok ? result.value.enabled : view.enabled });
    return result.ok;
  }

  /**
   * Start, stop, restart, upgrade (to `version`, or the latest), reimport or remove it. Removing keeps each instance's
   * store unless `keepStore` is false.
   */
  async act(action: SystemAction, version?: string, keepStore?: boolean): Promise<Outcome<ActionOutcome>> {
    const name = this.name.value;
    if (name === undefined) { return { ok: false, problem: 'No system is open.' }; }
    this.acting.value = action;
    const result = await this.action.run(() => this.#perform(name, action, version, keepStore), `Couldn't ${action} ${name}.`);
    this.acting.value = undefined;
    if (result.ok && action !== 'remove') { void this.open(name); }
    return result;
  }

  async #perform(system: SystemName, action: SystemAction, version: string | undefined, keepStore: boolean | undefined): Promise<ActionOutcome> {
    switch (action) {
      case 'start': await this.#api.startSystem.call({ system }); return { kind: 'done' };
      case 'stop': await this.#api.stopSystem.call({ system }); return { kind: 'done' };
      case 'restart': await this.#api.restartSystem.call({ system, reason: RESTART_REASON }); return { kind: 'done' };
      case 'upgrade': {
        const upgraded = await this.#api.upgradeSystem.call({ system, ...(version === undefined || version === '' ? {} : { version }) });
        return { kind: 'upgrade', ...upgraded };
      }
      case 'reimport': return { kind: 'reimport', report: await this.#api.reimport.call({ system }) };
      case 'remove': await this.#api.removeSystem.call({ system, ...(keepStore === undefined ? {} : { keepStore }) }); return { kind: 'done' };
    }
  }

  #onEvent(event: UserEvent): void {
    const view = this.view.value.value;
    if (view === undefined || (event.type !== 'system' && event.type !== 'fn') || event.system !== view.name) { return; }
    if (event.type === 'system') {
      this.view.set({ ...view, status: event.status });
      return;
    }
    // a run of one of this system's fns settled: its numbers change in place
    const fns = this.fns.value.value;
    if (fns?.some((fn) => fn.name === event.fn) === true) { this.fns.set(fns.map((fn) => (fn.name === event.fn ? { ...fn, stats: event.stats } : fn))); }
  }
}
