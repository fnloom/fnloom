/**
 * The Sources tab's callers, made once from the one hub client: the kinds of source, each source and changing it,
 * syncs (started here, a local folder's or picked files' names sent a page at a time, the wanted files uploaded and
 * handed over), the file ledger and a person's decisions, re-evaluating, pausing, rolling back, letting held files in,
 * and each source's versions and audit. Uploads go through the hub's presigned `upload` and `uploaded`. Live changes
 * (progress, decisions, wanted files) come through `SourceEvents`.
 */
import type { ContextGroupId, ContextSourceId, SourceChange } from '@fnloom/core';
import type { Hub } from '../../api/client.ts';
import type { UserEvents } from '../../api/notifications.ts';

/** Make the sources callers. */
export function sourcesApi(hub: Hub) {
  return {
    kinds: hub.caller('sourceKinds', { dedupe: true }),
    /** The values to pick for a kind's location field (repositories, folders), a tree level at a time. */
    choices: hub.caller('sourceChoices'),
    list: hub.caller('contextSources', { lastOnly: true }),
    get: hub.caller('contextSource'),
    add: hub.caller('addContextSource'),
    update: hub.caller('updateContextSource'),
    remove: hub.caller('removeContextSource'),
    sync: hub.caller('syncContextSource'),
    preview: hub.caller('previewSourceList'),
    listPage: hub.caller('sourceListPage'),
    wanted: hub.caller('sourceWanted'),
    ready: hub.caller('sourceFileReady'),
    files: hub.caller('sourceFiles', { lastOnly: true }),
    decide: hub.caller('decideSourceFiles'),
    reevaluate: hub.caller('reevaluateSource'),
    pause: hub.caller('pauseContextSources'),
    rollback: hub.caller('rollbackSource'),
    release: hub.caller('releaseSourceFile'),
    syncs: hub.caller('sourceSyncs'),
    audit: hub.caller('sourceAudit'),
    upload: hub.caller('upload'),
    uploaded: hub.caller('uploaded'),
  };
}

/** The sources callers. */
export type SourcesApi = ReturnType<typeof sourcesApi>;

/** One live change of a source, as the hub's `source` user event carries it. */
export interface SourceEvent {
  readonly source: ContextSourceId;
  readonly group: ContextGroupId;
  readonly change: SourceChange;
}

/** Listen to sources' live changes; returns the function that stops listening. */
export type SourceEvents = (listener: (event: SourceEvent) => void) => () => void;

/** Sources' changes from the user's live events (the hub's `user` channel). */
export function sourceEvents(events: UserEvents): SourceEvents {
  return (listener) => events((event) => { if (event.type === 'source') { listener({ source: event.source, group: event.group, change: event.change }); } });
}
