/**
 * Build 6: the hub link calls that read what people may or may not see, each checked as the person of the run it
 * names (its turn's user), or as the system itself without a run: `resource` (a whole read, or only some sections'
 * text) and `resourceSections`. A system's resource is read from the instance serving it, one of the hub's own
 * (`hub://resources/…`, an upload) from the hub's store, only for a run: a person's files aren't a system's to read by
 * itself. A run in a chat reads nothing an instance the chat turned off serves. And `grantPairing`, the one-time token an
 * approved install run asks for. The run a call names must be the asking system's own. The access and resource services
 * are looked up when a call arrives.
 */
import { reject as refuse, spec, type HandlerFor } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { hubLinkSpec, instanceLabel, isSettled, type ActorId, type LinkSession, type ReadWant, type ResourceRead, type ResourceUri, type RunId, type SectionKey } from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { ContentStore } from '../api/index.ts';
import type { ChatInstanceReads } from '../resources/chat-instances.ts';
import type { Asking, FormService, ResourceReader } from '../resources/index.ts';
import { isHubUri, textOf } from '../resources/rules.ts';
import { runIsOf } from '../execution/link-handlers.ts';
import { PROPOSED_KEY } from '../execution/runs.ts';
import type { HubStore } from '../store/index.ts';
import type { ResourceRouter } from './index.ts';
import type { StorePairingService } from './pairing.ts';
import type { FileUses } from '../resources/uses.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of the hub link this module answers. */
export const READS_LINK_SPEC = spec({
  endpoints: { resource: endpoints.resource, resourceSections: endpoints.resourceSections, grantPairing: endpoints.grantPairing },
});
type ReadsSpec = typeof READS_LINK_SPEC;
type ReadsHandlers = { [K in keyof ReadsSpec['endpoints']]: HandlerFor<ReadsSpec, ReadsSpec['endpoints'][K]> };

/** The longest text of a hub resource sent in the answer itself, in bytes; longer text is fetched with `content`. */
const INLINE_TEXT = 64 * 1024;

/** What the reads use, each looked up when a call arrives. */
export interface LinkReadDeps {
  readonly store: () => HubStore;
  readonly access: (actor: ActorId) => Promise<AccessScope>;
  readonly router: () => Pick<ResourceRouter, 'read'>;
  readonly reader: () => Pick<ResourceReader, 'read' | 'outline'>;
  /** The hub's own resources, and the store their long text is fetched from. */
  readonly forms: () => Pick<FormService, 'snapshot' | 'primary'>;
  readonly content: () => Pick<ContentStore, 'put' | 'read'>;
  /** A person's file read in a chat is used by it (`resources/uses.ts`). Absent in a test that keeps no uses. */
  readonly uses?: () => Pick<FileUses, 'inChat'>;
  readonly pairing: () => Pick<StorePairingService, 'grant'>;
  /** Refuses a read for a run in a chat of a resource on an instance the chat turned off (`resources/chat-instances.ts`). */
  readonly inChat?: ChatInstanceReads;
}

/**
 * Who a link call reads as: the person of the run it names, or the system's own actor without one. The run must be
 * the asking instance's own and still acting: not settled, or settled with an undo still to come (an undo acts for
 * the run it undoes).
 */
export async function askingOf(store: HubStore, link: LinkSession, run: RunId | undefined): Promise<Asking> {
  if (run !== undefined) {
    const row = await store.table('runs').get(run);
    if (row === undefined || !runIsOf(row, link)) throw refuse(403, 'NOT_YOUR_RUN', `run ${run} is not ${instanceLabel(link)}'s`);
    if (isSettled(row.status) && (row.status === 'undone' || row.undo === undefined)) throw refuse(403, 'RUN_SETTLED', `run ${run} has settled`);
    // a run a system proposed for a person (a Claude permit) sits in the system's own turn but acts for that person
    const proposedFor = row.parent === undefined && row.key.startsWith(PROPOSED_KEY);
    const actor = proposedFor ? row.actor : (await store.table('turns').get(row.turn))?.user.id ?? row.actor;
    return { actor, run, ...(row.session === undefined ? {} : { session: row.session }) };
  }
  const actor = (await store.table('systems').get(link.system))?.actor;
  if (actor === undefined) throw refuse(403, 'NO_SYSTEM_ACTOR', `${link.system} has no actor to read as`);
  return { actor };
}

/** `askingOf` with what that actor may see. */
export async function readerOf(deps: Pick<LinkReadDeps, 'store' | 'access'>, link: LinkSession, run: RunId | undefined): Promise<{ asking: Asking; scope: AccessScope }> {
  const asking = await askingOf(deps.store(), link, run);
  return { asking, scope: await deps.access(asking.actor) };
}

/** A resource the reader may not see reads as missing, as it does in the browser. */
async function needSeen(deps: Pick<LinkReadDeps, 'uses'>, scope: AccessScope, uri: ResourceUri, asking: Asking): Promise<void> {
  if (!(await scope.seesUri(uri))) throw refuse(404, 'RESOURCE_NOT_FOUND', `no resource ${uri}`);
  if (asking.session !== undefined) await deps.uses?.().inChat(asking.session, [uri], asking.actor);
}

/**
 * A read of one of the hub's own resources, which no system serves: its record, its bytes as kept, and its text (a text
 * file's own, as the system asking may parse it: CSV, HTML; any other file's as models read it).
 */
async function readOwn(deps: Pick<LinkReadDeps, 'forms' | 'content'>, uri: ResourceUri, want: readonly ReadWant[], asking: Asking, signal: AbortSignal | undefined): Promise<ResourceRead> {
  if (asking.run === undefined) throw refuse(404, 'RESOURCE_NOT_FOUND', `no resource ${uri}`);
  const { stat, links, raw } = await deps.forms().snapshot(uri, asking);
  const read: ResourceRead = { stat, ...(want.includes('links') ? { links } : {}), ...(want.includes('bytes') ? { bytes: raw } : {}) };
  if (!want.includes('text')) return read;
  const text = textOf(await deps.content().read(raw, 0, raw.size)) ?? (await deps.forms().primary(uri, asking, signal === undefined ? {} : { signal })).text;
  const bytes = new TextEncoder().encode(text);
  return { ...read, text: bytes.length <= INLINE_TEXT ? { inline: text } : { ref: await deps.content().put(bytes, 'text/plain; charset=utf-8') } };
}

/** The handlers. */
export function linkReadHandlers(deps: LinkReadDeps): ReadsHandlers {
  return {
    resource: async ({ data, link, signal }): Promise<ResourceRead> => {
      const { asking, scope } = await readerOf(deps, link, data.run);
      await needSeen(deps, scope, data.uri, asking);
      // a whole read goes straight to the instance, past the forms service's own check
      await deps.inChat?.(data.uri, asking);
      const { uri, sections } = data;
      // with sections, the whole text isn't needed: theirs replaces it
      const read = isHubUri(uri) ? await readOwn(deps, uri, sections === undefined ? data.want : data.want.filter((want) => want !== 'text'), asking, signal) : await deps.router().read(uri, data.want, signal);
      if (sections === undefined) return read;
      // only the named sections' text, in the order asked, each under its heading line
      const texts = await Promise.all(sections.map(async (section: SectionKey) => (await deps.reader().read({ uri, section }, asking)).text));
      return { ...read, text: { inline: texts.join('\n\n') } };
    },
    resourceSections: async ({ data, link }) => {
      const { asking, scope } = await readerOf(deps, link, data.run);
      await needSeen(deps, scope, data.uri, asking);
      return deps.reader().outline(data.uri, asking);
    },
    grantPairing: ({ data, link }) => deps.pairing().grant(data, { system: link.system, instance: link.instance }),
  };
}

/** The reads as an `@ayepi/plugin` on the hub link (the link module binds `linkSession`). */
export function linkReadsPlugin(deps: LinkReadDeps) {
  return plugin({ name: 'link.reads', spec: READS_LINK_SPEC }).handlers(() => linkReadHandlers(deps));
}
