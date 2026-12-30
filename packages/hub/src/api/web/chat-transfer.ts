/**
 * Chats in and out over the web (`core/chat-transfer.ts`, `chat/transfer/`): one chat the person sees as Markdown or
 * JSON (the same read as `hub/chat_export`), chats as a zip with their files (some the person sees, or every chat of
 * their own) put in the content store with a download link, and importing an export the person uploaded as chats of
 * their own. An import reads only a file the person handed over themselves; one that isn't an export answers 422.
 */
import { plugin } from '@ayepi/plugin';
import { reject } from '@ayepi/core';
import { chatTransferSlice, type Session } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { allRows } from '../../store/rows.ts';
import { ChatExporter, exportCosts, safeFileName } from '../../chat/transfer/export.ts';
import { ChatImporter } from '../../chat/transfer/import.ts';
import { ImportRefused } from '../../chat/transfer/sources.ts';
import { mayGiveContent } from '../../resources/ownership.ts';
import { resourceFiles } from '../../chat/files.ts';
import type { HubReads } from '../reads.ts';
import { visibleSession, type FullHandlers, type Viewer } from './access.ts';
import type { authPlugin } from './auth.ts';

/** The chats a zip of "every chat" holds: the person's own (archived ones too), oldest first; never compare forks or subagents' chats. */
async function ownChats(hub: HubServices, who: Viewer): Promise<Session[]> {
  return allRows(hub.store.table('sessions'), {
    where: { owner: who.id, forkOf: { exists: false }, subagentOf: { exists: false } },
    order: [['createdAt', 'asc'], ['id', 'asc']],
  });
}

/** The chat transfer plugin. */
export function chatTransferPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>, reads: HubReads) {
  const exporter = new ChatExporter({ store: hub.store, clock: hub.clock });
  const importer = new ChatImporter({
    store: hub.store, bus: hub.bus, log: hub.log, clock: hub.clock, catalog: hub.catalog,
    read: (ref) => hub.api.content.read(ref, 0, ref.size),
    // a restored chat's files: kept as the importer's, from the zip or what the importer may hand over of this hub's
    files: {
      content: hub.api.content,
      keep: resourceFiles(() => hub.resources, () => hub.api.content),
      mayGive: async (hash, actor) => mayGiveContent({ store: hub.store, content: hub.api.content, sees: async (uris) => (await hub.access.scope(actor)).seesUris(uris) }, hash, actor),
    },
  });
  return plugin({ name: 'web.chatTransfer', spec: chatTransferSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof chatTransferSlice> => ({
      chatExport: ({ data, user }) => reads.chat_export(data, user),
      chatsExport: async ({ data, user }) => {
        const sessions = data.sessions === undefined ? await ownChats(hub, user) : await Promise.all(data.sessions.map((id) => visibleSession(hub, id, user)));
        if (sessions.length === 0) throw reject(404, 'NO_CHATS', 'You have no chats to export yet.');
        const { content } = hub.api;
        const { bytes, missingFiles } = await exporter.zip(sessions, { files: data.files === true, content, ...await exportCosts(hub.store, user) });
        const ref = await content.put(bytes, 'application/zip');
        const one = sessions.length === 1 ? sessions[0] : undefined;
        const name = one === undefined ? `fnloom chats ${new Date(hub.clock()).toISOString().slice(0, 10)}.zip` : `${safeFileName(one.title)}.zip`;
        hub.log.info('chat.exported', { user: user.id, chats: sessions.length, files: data.files === true, size: ref.size, missingFiles });
        return { ...ref, url: await content.presignDownload(ref, name), name, chats: sessions.length, missingFiles };
      },
      chatImport: async ({ data, user }) => {
        const { content } = hub.api;
        const sees = async (uris: readonly string[]): Promise<ReadonlySet<string>> => (await hub.access.scope(user.id)).seesUris(uris);
        if (!(await content.has(data.file)) || !(await mayGiveContent({ store: hub.store, content, sees }, data.file.hash, user.id))) throw reject(404, 'CONTENT_NOT_FOUND', `no content ${data.file.hash}; upload it first`);
        return importer.import({ owner: user.id, file: data.file, folder: data.folder, archive: data.archive }).catch((error: unknown) => {
          if (error instanceof ImportRefused) throw reject(422, 'IMPORT_REFUSED', error.message);
          throw error;
        });
      },
    }));
}
