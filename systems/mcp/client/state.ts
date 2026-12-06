/**
 * The MCP servers page's state, over the hub client the page host gives (calls run as the admin looking at it). The
 * list is this system's instances, each with its status (`mcp/server_status` read quietly on that instance: state, what
 * the server said about itself, counts, degraded tools); adding one (`addInstance`: the hub installs the bundled folder,
 * pairs, configures and starts it), saving one's config (`configureSystem`, kept secrets sent back as `SECRET_KEPT`) and
 * removing one. One server's page adds what it mirrors into the hub: its tools (the fns routed to it), its prompts
 * (context items with `/commands`, by the hub's `contexts` list) and its resources (under `mcp://<instance>/`, browsed
 * in the resource browser).
 */
import {
  ContextRecord, QualifiedName, type ActionMessagesSettings, type ActionMessagesView, type ActionTemplateProblem, type ActionTemplates, type ActionTemplatesView, type FnRecord,
  type InstanceName, type InstanceRef, type InstanceView, type JsonObject,
} from '@fnloom/core';
import type { HubClient } from '@fnloom/sdk';
import { Loaded, problemText, Task, type Outcome } from '@fnloom/sdk/client-ui/state';
import { shallowRef } from 'vue';
import { McpServerStatus } from '../shared/servers.ts';
import { MCP, promptsOf, promptsQuery, type StatusRead } from './logic.ts';

/** The fn that answers a server's status. */
export const SERVER_STATUS_FN = QualifiedName.parse(`${MCP}/server_status`);

/** What saving a config came to: its new version, or the hub's problems with it. */
export type ConfigResult = { readonly ok: true; readonly version: number } | { readonly ok: false; readonly problems: readonly string[] };

/** The fns a fleet instance owns: those routed to it alone. */
export function instanceFns(fns: readonly FnRecord[], instance: InstanceName): FnRecord[] {
  return fns.filter((fn) => fn.decl.routing?.to === 'instance' && fn.decl.routing.instance === instance);
}

/** The MCP servers, their statuses, and the open server's tools and prompts; adding, changing and removing servers. */
export class McpServersStore {
  readonly #hub: Pick<HubClient, 'caller'>;
  readonly list = new Loaded<readonly InstanceView[]>();
  readonly adding = new Task();
  readonly saving = new Task();
  readonly removing = new Task();
  /** Each server's last status read, by instance. */
  readonly statuses = shallowRef<ReadonlyMap<InstanceName, StatusRead>>(new Map());
  /** The open server. */
  readonly open = shallowRef<InstanceName | undefined>(undefined);
  readonly tools = new Loaded<readonly FnRecord[]>();
  readonly prompts = new Loaded<readonly ContextRecord[]>();
  /** The admin's action message switches (`actionMessages`). */
  readonly messages = new Loaded<ActionMessagesView>();
  readonly savingMessages = new Task();
  /** The open server's actions with their status templates. */
  readonly actions = new Loaded<readonly ActionTemplatesView[]>();
  /** Saving, resetting or rewriting one action's templates. */
  readonly changingAction = new Task();

  constructor(hub: Pick<HubClient, 'caller'>) {
    this.#hub = hub;
  }

  /** Read the servers; `quiet` keeps the loading state off (a refresh). */
  async loadList(quiet = false): Promise<void> {
    await this.list.load(() => this.#hub.caller('instances').call({ system: MCP }), "Couldn't load the MCP servers.", quiet);
  }

  /** Read the servers, then each one's status. */
  async load(quiet = false): Promise<void> {
    await this.loadList(quiet);
    await Promise.all((this.list.value.value ?? []).map((view) => this.readStatus(view.instance)));
  }

  /** One server, once listed. */
  find(instance: InstanceName): InstanceView | undefined {
    return this.list.value.value?.find((view) => view.instance === instance);
  }

  /** Read one server's status from its instance. */
  async readStatus(instance: InstanceName): Promise<void> {
    let read: StatusRead;
    try {
      const result = await this.#hub.caller('readFn').call({ fn: SERVER_STATUS_FN, args: { instance } });
      const parsed = McpServerStatus.safeParse(result);
      read = parsed.success ? { status: parsed.data } : { problem: 'Its status came back in a shape this page does not know.' };
    } catch (error) {
      read = { problem: problemText(error, "Couldn't read its status.") };
    }
    this.statuses.value = new Map([...this.statuses.value, [instance, read]]);
  }

  /** The status of a server, once read. */
  statusOf(instance: InstanceName): McpServerStatus | undefined {
    const read = this.statuses.value.get(instance);
    return read !== undefined && 'status' in read ? read.status : undefined;
  }

  /** Open one server's page: its status, tools and prompts (again, quietly, when it is the one open). */
  async show(instance: InstanceName): Promise<void> {
    const same = this.open.value === instance;
    if (!same) { this.close(); }
    this.open.value = instance;
    await Promise.all([
      this.loadList(this.list.value.value !== undefined),
      this.readStatus(instance),
      this.tools.load(async () => instanceFns(await this.#hub.caller('systemFns').call({ system: MCP }), instance), "Couldn't load its tools.", same),
      this.prompts.load(async () => {
        const page = await this.#hub.caller('query').call(promptsQuery(instance));
        return promptsOf(ContextRecord.array().parse(page.items), instance);
      }, "Couldn't load its prompts.", same),
      this.loadActions(instance, same),
    ]);
  }

  close(): void {
    this.open.value = undefined;
    this.tools.reset();
    this.prompts.reset();
    this.actions.reset();
  }

  /** Read the action message switches. */
  async loadMessages(quiet = false): Promise<void> {
    await this.messages.load(() => this.#hub.caller('actionMessages').call({}), "Couldn't load the action message settings.", quiet);
  }

  /** Save the action message switches. */
  async saveMessages(value: ActionMessagesSettings): Promise<boolean> {
    const result = await this.savingMessages.run(() => this.#hub.caller('setActionMessages').call({ value }), "Couldn't save the action message settings.");
    if (result.ok) { this.messages.set(result.value); }
    return result.ok;
  }

  /** Read a server's actions with their status templates. */
  async loadActions(instance: InstanceName, quiet = false): Promise<void> {
    await this.actions.load(() => this.#hub.caller('actionTemplates').call({ system: MCP, instance }), "Couldn't load its action messages.", quiet);
  }

  /** Save an admin's templates for an action: the problems when one fails its check (nothing is saved then). */
  async editAction(fn: QualifiedName, templates: ActionTemplates): Promise<{ readonly ok: boolean; readonly problems: readonly ActionTemplateProblem[] }> {
    const result = await this.changingAction.run(() => this.#hub.caller('editActionTemplates').call({ fn, templates }), "Couldn't save its messages.");
    if (!result.ok) { return { ok: false, problems: [] }; }
    if (result.value.problems.length === 0) { this.#replace(result.value.view); }
    return { ok: result.value.problems.length === 0, problems: result.value.problems };
  }

  /** Drop an admin's edits of an action's templates. */
  async resetAction(fn: QualifiedName): Promise<boolean> {
    const result = await this.changingAction.run(() => this.#hub.caller('resetActionTemplates').call({ fn }), "Couldn't reset its messages.");
    if (result.ok) { this.#replace(result.value); }
    return result.ok;
  }

  /** Have the model write an action's templates again. */
  async rewriteAction(fn: QualifiedName): Promise<boolean> {
    const result = await this.changingAction.run(() => this.#hub.caller('rewriteActionTemplates').call({ fn }), "Couldn't write its messages again.");
    if (result.ok) { this.#replace(result.value); }
    return result.ok;
  }

  #replace(view: ActionTemplatesView): void {
    this.actions.set((this.actions.value.value ?? []).map((one) => (one.fn === view.fn ? view : one)));
  }

  /** Add a server as an instance with its config; the list is read again after. */
  async add(instance: InstanceName, config: JsonObject, description?: string): Promise<Outcome<InstanceRef>> {
    const result = await this.adding.run(
      () => this.#hub.caller('addInstance').call({ system: MCP, instance, config, ...(description === undefined ? {} : { description }) }),
      `Couldn't add ${instance}.`,
    );
    if (result.ok) { void this.load(true); }
    return result;
  }

  /** Save a server's config; the hub refuses one that isn't valid for the config type, and says why. */
  async configure(instance: InstanceName, config: JsonObject): Promise<ConfigResult> {
    const result = await this.saving.run(() => this.#hub.caller('configureSystem').call({ system: MCP, instance, config }), "Couldn't save the settings.");
    if (!result.ok) { return { ok: false, problems: [result.problem] }; }
    if ('problems' in result.value) { return { ok: false, problems: result.value.problems }; }
    void this.loadList(true);
    return { ok: true, version: result.value.version };
  }

  /** Remove a server: its instance, fns, config and folders go. */
  async remove(instance: InstanceName): Promise<boolean> {
    const result = await this.removing.run(() => this.#hub.caller('removeInstance').call({ system: MCP, instance }), `Couldn't remove ${instance}.`);
    if (result.ok && result.value.ok) { this.list.set((this.list.value.value ?? []).filter((view) => view.instance !== instance)); }
    return result.ok && result.value.ok;
  }
}
