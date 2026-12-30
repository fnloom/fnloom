/**
 * The manifest as it is now: the contract's, plus fns and types added at runtime and every runtime patch (`SystemTable.patch`). Its hash goes in `hello`, so the hub only asks
 * for the manifest when its copy is stale; runtime changes go as patches carrying the new hash.
 */
import { Json, Manifest, ManifestPatch, SystemName, splitName, type ClientAssets, type FnDecl, type InstanceName, type ProviderModelDecl, type QualifiedName, type TypeDecl } from '@fnloom/core';
import type { AnyFnDef } from '../fn.ts';
import { canonicalJson, fnDecl, manifestBody, sha256, type ManifestOptions } from '../manifest.ts';
import type { SystemPatch, SystemTable } from './table.ts';

/** The systems a runtime fn refers to (its deps and its kind), other than its own. */
function systemsOf(own: string, def: AnyFnDef): string[] {
  const names: QualifiedName[] = [...Object.values(def.deps).map((dep) => dep.name), ...(def.kind === 'native' ? [] : [def.kind.name])];
  return names.map((name) => splitName(name).system).filter((system) => system !== own);
}

/** The manifest's `runtime` field: absent when nothing was added while running, so a contract-only hash is unchanged. */
function runtimeOf(entries: NonNullable<Manifest['runtime']>): Pick<Manifest, 'runtime'> {
  return Object.keys(entries).length === 0 ? {} : { runtime: entries };
}

interface ManifestKey { readonly version: number; readonly instance: InstanceName | undefined; readonly client: ClientAssets | undefined }
interface BodyKey { readonly instance: InstanceName | undefined; readonly client: ClientAssets | undefined; readonly runtimeModels: readonly ProviderModelDecl[] }

/** Whether the manifest kept under `a` is still current for `b` (objects by identity: the table and `setClient` replace them whole). */
function sameManifestKey(a: ManifestKey, b: ManifestKey): boolean {
  return a.version === b.version && a.instance === b.instance && a.client === b.client;
}

function sameBodyKey(a: BodyKey, b: BodyKey): boolean {
  return a.instance === b.instance && a.client === b.client && a.runtimeModels === b.runtimeModels;
}

/**
 * Builds the current manifest and the patches that keep the hub's copy current. The manifest is kept until something it
 * is built from moves (the table's version, the instance name, the client assets), so a run of patches doesn't rebuild,
 * parse and hash the whole manifest for each one; the body derived from the contract is kept apart, since only the
 * instance, the client assets and the runtime provider's models change it.
 */
export class ManifestState {
  readonly #table: SystemTable;
  readonly #options: ManifestOptions;
  #client: ClientAssets | undefined;
  /** The instance this process is now (the hub's welcome may name it), for the runtime provider's name. */
  readonly #instance: (() => InstanceName) | undefined;
  #body: { readonly key: BodyKey; readonly body: Omit<Manifest, 'hash'> } | undefined;
  #manifest: { readonly key: ManifestKey; readonly manifest: Promise<Manifest> } | undefined;

  constructor(table: SystemTable, options: ManifestOptions, instance?: () => InstanceName) {
    this.#table = table;
    this.#options = options;
    this.#instance = instance;
    this.#client = options.client;
  }

  /** Set the client assets (once they are uploaded). */
  setClient(client: ClientAssets | undefined): void {
    this.#client = client;
  }

  /** The manifest as it is now, hashed and checked; the same one until the table, instance or client assets change. */
  current(): Promise<Manifest> {
    const key: ManifestKey = { version: this.#table.version, instance: this.#instance?.(), client: this.#client };
    const kept = this.#manifest;
    if (kept !== undefined && sameManifestKey(kept.key, key)) { return kept.manifest; }
    const manifest = this.#build(key.instance);
    this.#manifest = { key, manifest };
    // a failed build is not kept: the next call tries again
    manifest.catch(() => { if (this.#manifest?.manifest === manifest) { this.#manifest = undefined; } });
    return manifest;
  }

  /** The body derived from the contract, kept while its inputs are the same. */
  #contractBody(instance: InstanceName | undefined): Omit<Manifest, 'hash'> {
    const key: BodyKey = { instance, client: this.#client, runtimeModels: this.#table.runtimeModels() };
    if (this.#body !== undefined && sameBodyKey(this.#body.key, key)) { return this.#body.body; }
    const body = manifestBody(this.#table.contract, { ...this.#options, ...(instance === undefined ? {} : { instance }), runtimeModels: key.runtimeModels, ...(this.#client === undefined ? {} : { client: this.#client }) });
    this.#body = { key, body };
    return body;
  }

  async #build(instance: InstanceName | undefined): Promise<Manifest> {
    const contract = this.#table.contract;
    const body = this.#contractBody(instance);
    const added = [...this.#table.added()];
    const requires = new Set<string>(body.requires);
    for (const [, { def }] of added) {
      for (const system of systemsOf(contract.name, def)) { requires.add(system); }
    }
    // runtime types replace a contract type of the same name, which the table refuses, so they only add
    const table = this.#table;
    const fns = table.overlay('fns', [...body.fns, ...added.map(([local, { def }]) => fnDecl(local, def))]);
    for (const decl of fns) {
      if (decl.kind !== 'native' && splitName(decl.kind).system !== contract.name) { requires.add(splitName(decl.kind).system); }
    }
    const lists = table.lists() ?? {};
    const full = {
      ...body,
      ...lists,
      types: table.overlay('types', [...body.types, ...table.addedTypes().values()]),
      settings: table.overlay('settings', body.settings),
      attachments: table.overlay('attachments', body.attachments),
      kinds: table.overlay('kinds', body.kinds),
      fns,
      context: table.overlay('context', body.context),
      hooks: table.overlay('hooks', body.hooks),
      mentions: table.overlay('mentions', body.mentions),
      sectioners: table.overlay('sectioners', body.sectioners),
      actions: table.overlay('actions', body.actions),
      requires: [...requires].sort().map((system) => SystemName.parse(system)),
      ...runtimeOf(table.runtimeEntries()),
    };
    return Manifest.parse({ ...full, hash: await sha256(canonicalJson(Json.parse(full))) });
  }

  /** The current hash. */
  async hash(): Promise<string> {
    return (await this.current()).hash;
  }

  /** A patch that adds (or replaces) one fn. */
  async upsert(local: string, def: AnyFnDef): Promise<ManifestPatch> {
    const decl: FnDecl = fnDecl(local, def);
    return ManifestPatch.parse({ hash: await this.hash(), upsert: { fns: [decl] }, remove: {} });
  }

  /** A patch that adds or replaces types and removes others, by local name (as the table now holds them). */
  async types(upsert: readonly TypeDecl[], remove: readonly string[]): Promise<ManifestPatch> {
    return ManifestPatch.parse({ hash: await this.hash(), upsert: upsert.length === 0 ? {} : { types: [...upsert] }, remove: remove.length === 0 ? {} : { types: [...remove] } });
  }

  /** The wire patch of a change the table has applied: its entries as sent, and the new hash. */
  async patch(change: SystemPatch): Promise<ManifestPatch> {
    return ManifestPatch.parse({
      hash: await this.hash(),
      upsert: change.upsert ?? {},
      remove: change.remove ?? {},
      ...(change.lists === undefined ? {} : { lists: change.lists }),
      ...(change.roots === undefined ? {} : { roots: change.roots }),
    });
  }

  /** A patch that sends the providers as they are now (the runtime provider's models changed), whole. */
  async providers(): Promise<ManifestPatch> {
    const current = await this.current();
    return ManifestPatch.parse({ hash: current.hash, upsert: {}, remove: {}, lists: { providers: current.providers ?? [] } });
  }

  /** A patch that removes one fn. */
  async remove(local: string): Promise<ManifestPatch> {
    return ManifestPatch.parse({ hash: await this.hash(), upsert: {}, remove: { fns: [local] } });
  }
}
