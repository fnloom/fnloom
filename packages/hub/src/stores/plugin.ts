/**
 * The system-store slice of the hub link: a system reports its store's status (`storeStatus`, any placement), a
 * system whose store is on the hub opens it and runs its statements, transactions and snapshots here, and a store
 * being moved to or from the hub crosses here as a whole copy in chunks (`storeExport`, `storeUpload`, ...). Each store
 * endpoint answers for the asking instance's own store and nothing else.
 */
import { spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { reject } from '@ayepi/core';
import { hubLinkSpec, type InstanceRef, type LinkSession } from '@fnloom/core';
import type { StoreMoves } from './moves.ts';
import type { SystemStores } from './service.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of `hubLinkSpec` the stores answer. */
export const STORES_LINK_SPEC = spec({
  endpoints: {
    storeOpen: endpoints.storeOpen, storeRun: endpoints.storeRun, storeMore: endpoints.storeMore, storeBegin: endpoints.storeBegin, storeCommit: endpoints.storeCommit,
    storeRollback: endpoints.storeRollback, storeSnapshot: endpoints.storeSnapshot, storeRestore: endpoints.storeRestore, storeStatus: endpoints.storeStatus,
    storeExport: endpoints.storeExport, storeDownload: endpoints.storeDownload, storeUpload: endpoints.storeUpload, storeUploadDone: endpoints.storeUploadDone,
    storeMoveProgress: endpoints.storeMoveProgress,
  },
});

/** The store an instance may change: its own; a worker replica (which only reads) is refused. */
function writer(s: SystemStores, link: LinkSession): InstanceRef {
  if (s.reader(link)) throw reject(403, 'STORE_READ_ONLY', 'A worker replica only reads its instance\'s store: no transactions, snapshots or restores.');
  return s.onHub(link);
}

/** The stores' link plugin, over the stores and moves services (looked up when a call comes). */
export function storesLinkPlugin(stores: () => SystemStores, moves: () => StoreMoves) {
  return plugin({ name: 'stores', spec: STORES_LINK_SPEC }).handlers(() => ({
    storeOpen: ({ link }) => { const s = stores(); return s.host.open(s.onHub(link)); },
    storeRun: async ({ data, link }) => {
      const s = stores();
      const ref = s.onHub(link);
      if (!s.reader(link)) return s.host.run(ref, data);
      // a worker replica reads its instance's store (opened again if that instance closed it) and only reads
      await s.host.open(ref);
      return s.host.run(ref, data, { readOnly: true });
    },
    // the next page of a statement's rows, for whoever ran it (a worker replica too: pages only read)
    storeMore: ({ data, link }) => { const s = stores(); return s.host.more(s.onHub(link), data.token); },
    storeBegin: ({ link }) => { const s = stores(); return s.host.begin(writer(s, link)); },
    storeCommit: ({ data, link }) => { const s = stores(); return s.host.commit(writer(s, link), data.lease); },
    storeRollback: ({ data, link }) => { const s = stores(); return s.host.rollback(writer(s, link), data.lease); },
    storeSnapshot: async ({ link }) => { const s = stores(); return { snapshot: await s.host.snapshot(writer(s, link)) }; },
    storeRestore: ({ data, link }) => { const s = stores(); return s.host.restore(writer(s, link), data.snapshot); },
    storeStatus: ({ data, link }) => stores().report(link, data),
    storeExport: ({ data, link }) => moves().exportCopy(link, data.move),
    storeDownload: ({ data, link }) => moves().download(link, data.move, data.offset, data.length),
    storeUpload: ({ data, link }) => moves().upload(link, data.move, data.offset, data.chunk),
    storeUploadDone: ({ data, link }) => moves().uploadDone(link, data.move, data.bytes, data.hash),
    storeMoveProgress: ({ data, link }) => { moves().progress(link, data.move, data.progress); },
  }));
}
