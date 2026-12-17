/**
 * Context owners on the Context pages: the group tree, a group made, changed,
 * swept, exported, imported or removed; the proposals the person may see (theirs to decide first) and deciding them;
 * and on an item's page its history, reverting, moving it and handing it to someone else. Each change answers whether
 * it worked and reloads what it touched; `changed` (a live context event) reloads the tree and proposals quietly.
 */
import type {
  ContextGroupDeleted, ContextBulkResult, ContextDecideArgs, ContextDecideResult, ContextExportResult, ContextGroupAddArgs, ContextGroupId, ContextGroupTree, ContextGroupUpdateArgs, ContextGroupView,
  ContextHistoryPage, ContextImportResult, ContextProposalsPage, ContextWriteResult, QualifiedName, SweepSummary, ActorId, ContextChangeId, ContextFile,
} from '@fnloom/core';
import { ref } from 'vue';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { ContextApi } from '../api/context.ts';

/** The callers the owners stores use. */
export type OwnersApi = Pick<ContextApi, 'groups' | 'addGroup' | 'updateGroup' | 'removeGroup' | 'switchGroup' | 'deleteGroup' | 'move' | 'setOwner' | 'history' | 'revert' | 'proposals' | 'decide' | 'sweep' | 'exportGroup' | 'importGroup'>;

/** The most proposals Review shows at once. */
export const PROPOSALS_PAGE = 100;

/** The group tree and what managers do with groups. */
export class ContextGroupsStore {
  readonly #api: OwnersApi;
  readonly tree = new Loaded<ContextGroupTree>();
  readonly saving = new Task();
  readonly sweeping = new Task();
  readonly moving = new Task();
  /** The last sweep's summary, by group. */
  readonly swept = ref<ReadonlyMap<ContextGroupId, SweepSummary>>(new Map());

  constructor(api: OwnersApi) {
    this.#api = api;
  }

  async load(quiet = false): Promise<void> {
    await this.tree.load(() => this.#api.groups.call({}), "Couldn't load the groups.", quiet);
  }

  /** A group by id, from the tree. */
  group(id: string): ContextGroupView | undefined {
    return this.tree.value.value?.groups.find((group) => group.id === id);
  }

  async add(args: ContextGroupAddArgs): Promise<Outcome<ContextGroupView>> {
    return this.#reloading(this.saving.run(() => this.#api.addGroup.call(args), "Couldn't add that group."));
  }

  async update(args: ContextGroupUpdateArgs): Promise<Outcome<ContextGroupView>> {
    return this.#reloading(this.saving.run(() => this.#api.updateGroup.call(args), "Couldn't save the group."));
  }

  async remove(id: ContextGroupId, moveTo?: ContextGroupId): Promise<Outcome<{ removed: boolean; moved: number }>> {
    return this.#reloading(this.saving.run(() => this.#api.removeGroup.call({ id, ...(moveTo === undefined ? {} : { moveTo }) }), "Couldn't remove the group."));
  }

  /** Turn a group off (kept, but nothing in it reaches a chat or a search) or back on. */
  async switchOn(id: ContextGroupId, on: boolean): Promise<Outcome<ContextGroupView>> {
    return this.#reloading(this.saving.run(() => this.#api.switchGroup.call({ id, on }), on ? "Couldn't turn the group on." : "Couldn't turn the group off."));
  }

  /** What removing a group with everything in it would take away (nothing changes). */
  async deleteDry(id: ContextGroupId): Promise<Outcome<ContextGroupDeleted>> {
    return this.saving.run(() => this.#api.deleteGroup.call({ id, dryRun: true }), "Couldn't count what the group holds.");
  }

  /** Remove a group with everything in it (admins). */
  async deleteAll(id: ContextGroupId): Promise<Outcome<ContextGroupDeleted>> {
    return this.#reloading(this.saving.run(() => this.#api.deleteGroup.call({ id }), "Couldn't remove the group."));
  }

  /** Sweep a group now, with its own options (or those given). */
  async sweep(id: ContextGroupId, options: Omit<Parameters<OwnersApi['sweep']['call']>[0], 'groups'> = {}): Promise<Outcome<SweepSummary>> {
    const result = await this.sweeping.run(() => this.#api.sweep.call({ ...options, groups: [id] }), "Couldn't sweep the group.");
    if (result.ok) { this.swept.value = new Map([...this.swept.value, [id, result.value]]); }
    return this.#reloading(Promise.resolve(result));
  }

  async export(group: ContextGroupId): Promise<Outcome<ContextExportResult>> {
    return this.saving.run(() => this.#api.exportGroup.call({ group }), "Couldn't export the group.");
  }

  async import(group: ContextGroupId, files: readonly ContextFile[]): Promise<Outcome<ContextImportResult>> {
    return this.#reloading(this.saving.run(() => this.#api.importGroup.call({ group, files: [...files] }), "Couldn't import those files."));
  }

  /** Move items into a group (some may become proposals). */
  async move(names: readonly QualifiedName[], group: ContextGroupId): Promise<Outcome<ContextBulkResult>> {
    return this.#reloading(this.moving.run(() => this.#api.move.call({ names: [...names], group }), "Couldn't move them."));
  }

  changed(): void {
    if (this.tree.value.value !== undefined) { void this.load(true); }
  }

  async #reloading<R>(work: Promise<Outcome<R>>): Promise<Outcome<R>> {
    const result = await work;
    if (result.ok) { await this.load(true); }
    return result;
  }
}

/** The proposals the person may see, and deciding them. */
export class ContextProposalsStore {
  readonly #api: OwnersApi;
  readonly page = new Loaded<ContextProposalsPage>();
  readonly deciding = new Task();
  /** The proposal being decided, so only its buttons spin. */
  readonly busyId = ref('');
  /** Only those this person decides (else also the ones they made). */
  readonly mine = ref(true);

  constructor(api: OwnersApi) {
    this.#api = api;
  }

  async load(quiet = false): Promise<void> {
    await this.page.load(() => this.#api.proposals.call({ mine: this.mine.value, limit: PROPOSALS_PAGE }), "Couldn't load the proposals.", quiet);
  }

  async decide(args: ContextDecideArgs): Promise<Outcome<ContextDecideResult>> {
    this.busyId.value = args.ids[0] ?? '';
    const result = await this.deciding.run(() => this.#api.decide.call(args), "Couldn't decide that.");
    this.busyId.value = '';
    if (result.ok) { await this.load(true); }
    return result;
  }

  changed(): void {
    if (this.page.value.value !== undefined) { void this.load(true); }
  }
}

/** One item's owner, group, history and open proposals, on its page. */
export class ContextItemOwnersStore {
  readonly #api: OwnersApi;
  readonly name = ref<QualifiedName | undefined>(undefined);
  readonly history = new Loaded<ContextHistoryPage>();
  readonly proposals = new Loaded<ContextProposalsPage>();
  readonly acting = new Task();

  constructor(api: OwnersApi) {
    this.#api = api;
  }

  async open(name: QualifiedName, quiet = false): Promise<void> {
    if (this.name.value !== name) { this.history.reset(); this.proposals.reset(); }
    this.name.value = name;
    await Promise.all([
      this.history.load(() => this.#api.history.call({ name, limit: 50 }), "Couldn't load its history.", quiet),
      this.proposals.load(() => this.#api.proposals.call({ name, limit: 20 }), "Couldn't load its proposals.", quiet),
    ]);
  }

  async reload(): Promise<void> {
    if (this.name.value !== undefined) { await this.open(this.name.value, true); }
  }

  close(): void {
    this.name.value = undefined;
    this.history.reset();
    this.proposals.reset();
  }

  async revert(change: ContextChangeId): Promise<Outcome<ContextWriteResult>> {
    const name = this.name.value;
    if (name === undefined) { return { ok: false, problem: 'No context item is open.' }; }
    return this.#reloading(this.acting.run(() => this.#api.revert.call({ name, change }), "Couldn't put it back."));
  }

  async move(group: ContextGroupId): Promise<Outcome<ContextBulkResult>> {
    const name = this.name.value;
    if (name === undefined) { return { ok: false, problem: 'No context item is open.' }; }
    return this.#reloading(this.acting.run(() => this.#api.move.call({ names: [name], group }), "Couldn't move it."));
  }

  async setOwner(owner: ActorId): Promise<Outcome<ContextBulkResult>> {
    const name = this.name.value;
    if (name === undefined) { return { ok: false, problem: 'No context item is open.' }; }
    return this.#reloading(this.acting.run(() => this.#api.setOwner.call({ names: [name], owner }), "Couldn't change its owner."));
  }

  async #reloading<R>(work: Promise<Outcome<R>>): Promise<Outcome<R>> {
    const result = await work;
    if (result.ok) { await this.reload(); }
    return result;
  }
}

/** A move's or an owner change's outcome in words: done, proposed (waiting for someone), or why not. */
export function bulkText(result: ContextBulkResult): { readonly tone: 'ok' | 'error'; readonly title: string; readonly body?: string } {
  if (result.changed.length > 0) return { tone: 'ok', title: 'Done' };
  if (result.proposed.length > 0) return { tone: 'ok', title: 'Proposed', body: 'Its owner or a manager of its group accepts it in Review.' };
  return { tone: 'error', title: "Couldn't do that", ...(result.skipped[0] === undefined ? {} : { body: result.skipped[0].reason }) };
}
