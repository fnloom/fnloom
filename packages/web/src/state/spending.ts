/**
 * Spending, read from the model calls' recorded costs (`core/spending.ts`): what people who aren't admins see of it
 * (the admin's setting), a person's own spending by chat and model, and for admins spend by provider, model, person
 * and chat with a trend, and tool usage (`core/tool-costs.ts`). Each panel asks for its own report.
 */
import { SPENDING_VISIBILITY_DEFAULT, type RequestWarning, type RequestWarningView, type SpendBy, type SpendingVisibility, type SpendingVisibilityView, type SpendPeriod, type SpendReport, type ToolUsageQuery, type ToolUsageReport } from '@fnloom/core';
import { computed, shallowRef } from 'vue';
import type { SpendingApi } from '../api/spending.ts';
import { Loaded, Task, type Outcome } from './loaded.ts';

/** The setting, a person's own spending, and admins' reports. */
export class SpendingStore {
  readonly #api: SpendingApi;
  /** What the hub said of the setting; undefined until it answers. */
  readonly view = shallowRef<SpendingVisibilityView | undefined>(undefined);
  /** The setting in use. */
  readonly visibility = computed<SpendingVisibility>(() => this.view.value?.value ?? SPENDING_VISIBILITY_DEFAULT);
  readonly saving = new Task();
  /** The request cost warning's threshold (`core/request-warning.ts`); undefined until the hub answers. */
  readonly warning = shallowRef<RequestWarningView | undefined>(undefined);
  readonly savingWarning = new Task();

  constructor(api: SpendingApi) {
    this.#api = api;
  }

  async load(): Promise<void> {
    try {
      this.view.value = await this.#api.spendingVisibility.call({});
    } catch {
      // the default stands
    }
  }

  /** Read the request cost warning's threshold. */
  async loadWarning(): Promise<void> {
    try {
      this.warning.value = await this.#api.requestWarning.call({});
    } catch {
      // the card shows it as unknown
    }
  }

  /** Set the request cost warning's threshold (admins); none turns it off. */
  async setWarning(value: RequestWarning): Promise<Outcome<RequestWarningView>> {
    const outcome = await this.savingWarning.run(() => this.#api.setRequestWarning.call({ value }), "Couldn't save the threshold.");
    if (outcome.ok) { this.warning.value = outcome.value; }
    return outcome;
  }

  /** Set it (admins). */
  async set(value: SpendingVisibility): Promise<Outcome<SpendingVisibilityView>> {
    const outcome = await this.saving.run(() => this.#api.setSpendingVisibility.call({ value }), "Couldn't save the setting.");
    if (outcome.ok) { this.view.value = outcome.value; }
    return outcome;
  }

  /** A report for a panel: spend by a grouping over a period (admins), or the person's own (`mine`). */
  report(): SpendReportSource {
    const loaded = new Loaded<SpendReport>();
    return {
      loaded,
      load: (by: SpendBy, period: SpendPeriod, mine = false) => loaded.load(
        () => (mine ? this.#api.mySpending.call({ by: by === 'model' ? 'model' : 'chat', period }) : this.#api.spending.call({ by, period })),
        "Couldn't read the spending.",
      ),
    };
  }

  /** Tool usage for the Tool usage panel (admins). */
  toolUsage(): { readonly loaded: Loaded<ToolUsageReport>; readonly load: (query: ToolUsageQuery) => Promise<void> } {
    const loaded = new Loaded<ToolUsageReport>();
    return { loaded, load: (query) => loaded.load(() => this.#api.toolUsage.call(query), "Couldn't read the tool usage.") };
  }
}

/** One panel's report and how to ask for it. */
export interface SpendReportSource {
  readonly loaded: Loaded<SpendReport>;
  readonly load: (by: SpendBy, period: SpendPeriod, mine?: boolean) => Promise<void>;
}
