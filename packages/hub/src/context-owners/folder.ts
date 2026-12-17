/**
 * A context group as a context folder: export writes each item the
 * group holds (not its sub-groups') as a markdown file with a YAML header, the same format a system's `context/` folder
 * uses (`ContextFileHeader`); import reads such files into a group as the person's own items. The same file imported
 * into the same group again updates its item (its name comes from the group and the file's key). Outside the person's
 * own groups a model's import waits for a manager (`pending_approval`), as any model's write there does. A file whose
 * item would be only a title, or too small to be useful (`contextFit`), is skipped with the reason.
 */
import { reject } from '@ayepi/core';
import { parseContextFile } from '@fnloom/sdk/server';
import {
  ContextDecl, levelReaches, qualify, withStatus, type ContextExportArgs, type ContextExportResult, type ContextImportArgs, type ContextImportResult, type ContextRecord, type MemoryScope,
} from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { sha256Hex } from '../link/keys.ts';
import type { Asking } from '../resources/index.ts';
import { slugOf } from '../resources/context.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { maySee, modelOutside, ownGroup } from './rights.ts';
import type { ContextOwnership } from './service.ts';

/** The header fields an export writes, when the item has them (each value written as JSON, which YAML reads as it is). */
function headerOf(record: ContextRecord, key: string): Record<string, unknown> {
  const { decl } = record;
  return {
    key, description: decl.description, summary: (decl.summary ?? decl.description).slice(0, 300),
    ...(decl.title === undefined ? {} : { title: decl.title }), ...(decl.question === undefined ? {} : { question: decl.question }),
    ...(decl.when === undefined ? {} : { when: decl.when }), ...(decl.tags.length === 0 ? {} : { tags: decl.tags }),
    ...(record.lastModified === undefined ? {} : { lastModified: new Date(record.lastModified).toISOString() }),
  };
}

/** A file's key, from an item's name: its local part, as a key may be spelled. */
function keyOf(record: ContextRecord): string {
  const local = record.name.slice(record.name.indexOf('/') + 1);
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(local) ? local : slugOf(local);
}

/** Export and import of groups. */
export class ContextFolders {
  readonly #store: HubStore;
  readonly #owners: () => ContextOwnership;
  readonly #clock: () => number;

  constructor(deps: { readonly store: HubStore; readonly owners: () => ContextOwnership; readonly clock: () => number }) {
    this.#store = deps.store;
    this.#owners = deps.owners;
    this.#clock = deps.clock;
  }

  /** `hub/ctx_export`: the items of a group this person manages that they may see, one file each. */
  async export(args: ContextExportArgs, who: Asking): Promise<ContextExportResult> {
    const owners = this.#owners();
    const asker = await owners.asker(who);
    if (asker.group(args.group) === undefined || asker.level(args.group) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.group}`);
    if (!levelReaches(asker.level(args.group), 'manage') && !ownGroup(args.group, asker)) throw reject(403, 'NO_MANAGE', 'only a manager of the group can export it');
    const files: ContextExportResult['files'] = [];
    const used = new Set<string>();
    for (const record of await allRows(this.#store.table('context'), { where: { group: args.group } })) {
      // an open plan question and context a plan staged (not approved yet) belong to their plan, not to the group's files
      if (!maySee(record, asker) || record.status === 'pending_plan' || record.status === 'staged') continue;
      let key = keyOf(record);
      while (used.has(key)) key = `${key}-2`;
      used.add(key);
      const header = Object.entries(headerOf(record, key)).map(([field, value]) => `${field}: ${JSON.stringify(value)}`).join('\n');
      files.push({ path: `${key}.md`, text: `---\n${header}\n---\n${record.decl.content ?? ''}\n` });
    }
    return { files };
  }

  /** `hub/ctx_import`: files into a group this person may add to, as their items (a model's outside their own groups wait for a manager). */
  async import(args: ContextImportArgs, who: Asking): Promise<ContextImportResult> {
    const owners = this.#owners();
    const place = await owners.placeNew({ group: args.group }, who);
    const asker = await owners.asker(who);
    const group = await owners.group(args.group);
    const result: ContextImportResult = { created: [], updated: [], proposed: [], skipped: [] };
    const scope: MemoryScope = await owners.scopeFor({ to: 'user', user: who.actor }, who.actor, args.group);
    for (const file of args.files) {
      const parsed = parseContextFile(file.path, file.text.replace(/\r\n/g, '\n'));
      if (parsed.file === undefined) { result.skipped.push({ path: file.path, reason: parsed.problems.map((one) => one.message).join('; ') || 'it is not a context file' }); continue; }
      const { decl: read } = parsed.file;
      const name = qualify('memory', `${slugOf(read.name)}-${sha256Hex(`${args.group}\n${read.name}`).slice(0, 8)}`);
      const existing = await this.#store.table('context').get(name);
      const content = read.content ?? '';
      if (existing !== undefined) {
        const edited = await owners.edit({ name, title: read.description, ...(content.trim() === '' ? {} : { text: content }), ...(read.question === undefined ? {} : { question: read.question }), ...(read.when === undefined ? {} : { when: read.when }), tags: read.tags, reason: `Imported again from ${file.path}.` }, who)
          .catch((error: unknown) => { result.skipped.push({ path: file.path, reason: error instanceof Error ? error.message : String(error) }); return undefined; });
        if (edited?.proposal !== undefined) result.proposed.push({ name, proposal: edited.proposal });
        else if (edited !== undefined) result.updated.push(name);
        continue;
      }
      const at = this.#clock();
      const decl = ContextDecl.parse({ ...read, name: name.slice(name.indexOf('/') + 1), summary: read.summary ?? read.description });
      const pending = modelOutside(args.group, asker) || group?.newStatus === 'pending_approval';
      const base: ContextRecord = {
        name, system: HUB_SYSTEM, origin: { type: 'memory', scope, author: who.actor, ...(who.run === undefined ? {} : { run: who.run }) }, decl, status: group?.newStatus === 'hidden' ? 'hidden' : 'active',
        owner: place.owner, group: args.group, lastModified: read.lastModified ?? at, mentions: { context: [], fns: [] }, stale: false, updatedAt: at,
        tokens: { full: estimateTokens(content), summary: estimateTokens(decl.summary ?? decl.description) },
      };
      // only a title, or too small to be useful: skipped with what is missing, never stored
      const unfit = owners.wordsUnfit(base, { title: decl.description, text: content, ...(decl.question === undefined ? {} : { question: decl.question }) });
      if (unfit !== undefined) { result.skipped.push({ path: file.path, reason: unfit }); continue; }
      const record = pending ? withStatus(base, 'pending_approval', { by: who.actor, reason: `Imported from ${file.path}; one of the group's managers approves it.`, at }) : base;
      await owners.persist(record, 'import', { by: who.actor, run: who.run, reason: `Imported from ${file.path}.` });
      if (pending) await owners.tellManagers(record);
      result.created.push(name);
    }
    return result;
  }
}
