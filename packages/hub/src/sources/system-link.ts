/**
 * The system side of source kinds systems offer: the hub link endpoints a system calls while it watches a source
 * (`sourceChanged`, `sourceToken`), and keeping those watches in step with the sources set to sync live.
 */
import { reject, spec } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { plugin } from '@ayepi/plugin';
import { CONNECTION_NEEDED, ConnectionNeeded, hubLinkSpec, type ContextSourceRecord } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { SourceKinds } from './kinds.ts';
import type { ContextSources } from './service.ts';
import type { SystemSourceKinds } from './system-kinds.ts';

/** The slice of `hubLinkSpec` the sources answer. */
export const SOURCES_LINK_SPEC = spec({ endpoints: { sourceChanged: hubLinkSpec.endpoints.sourceChanged, sourceToken: hubLinkSpec.endpoints.sourceToken } });

/** `sourceChanged` and `sourceToken`, each only for a source the asking system watches. */
export function sourcesLinkPlugin(deps: { readonly kinds: SystemSourceKinds; readonly store: HubStore }) {
  return plugin({ name: 'sources', spec: SOURCES_LINK_SPEC }).handlers(() => ({
    sourceChanged: ({ data, link }): void => {
      if (!deps.kinds.changed(link.system, data.source)) throw reject(404, 'NOT_WATCHED', `${link.system} isn't watching that source`);
    },
    sourceToken: async ({ data, link }) => {
      const source = await deps.store.table('contextSources').get(data.source);
      if (source === undefined) throw reject(404, 'NOT_FOUND', 'no such source');
      try {
        return await deps.kinds.watchToken(link.system, source);
      } catch (error) {
        if (error instanceof ConnectionNeeded) throw reject(401, CONNECTION_NEEDED, error.message);
        throw error;
      }
    },
  }));
}

/** How long changes are gathered before a watched source syncs (a burst of changes is one sync). */
const SETTLE = 30_000;
/** How often the watches are checked against the sources set to sync live. */
const CHECK_EVERY = 60_000;

/**
 * Keep the kinds systems offer up to date with the catalog, and watch every live, unpaused source of those kinds
 * through its system: a change it reports syncs the source after a short settle. Returns the stop.
 */
export function watchLiveSources(deps: {
  readonly kinds: SystemSourceKinds;
  readonly sourceKinds: SourceKinds;
  readonly sources: Pick<ContextSources, 'sync'>;
  readonly store: HubStore;
  readonly bus: Pick<EventBus, 'subscribe'>;
  readonly log: Logger;
}): () => void {
  const watching = new Map<string, { readonly key: string; readonly stop: () => void }>();
  const settling = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;
  let running: Promise<void> = Promise.resolve();

  const changed = (source: ContextSourceRecord): void => {
    if (settling.has(source.id)) return;
    const timer = setTimeout(() => {
      settling.delete(source.id);
      void deps.sources.sync({ source: source.id }, { actor: source.owner }, { scheduled: true }).catch((error: unknown) => {
        deps.log.info('sources.live.sync-skipped', { source: source.id, error: error instanceof Error ? error.message : String(error) });
      });
    }, SETTLE);
    timer.unref();
    settling.set(source.id, timer);
  };

  /** Start the watches that should run and stop the ones that shouldn't; `refresh` reads the kinds again first, `restart` also stops every watch (a system came or went). */
  const check = async (how: 'check' | 'refresh' | 'restart'): Promise<void> => {
    if (how !== 'check') await deps.kinds.refresh();
    if (how === 'restart') {
      for (const watch of watching.values()) watch.stop();
      watching.clear();
    }
    const live = new Map<string, ContextSourceRecord>();
    for (const source of await allRows(deps.store.table('contextSources'))) {
      if (source.schedule.mode !== 'live' || source.paused !== undefined) continue;
      const driver = deps.sourceKinds.get(source.kind);
      if (driver?.system === undefined || driver.watch === undefined) continue;
      live.set(source.id, source);
    }
    for (const [id, watch] of watching) {
      const source = live.get(id);
      if (source === undefined || watch.key !== watchKey(source)) { watch.stop(); watching.delete(id); }
    }
    for (const [id, source] of live) {
      if (watching.has(id)) continue;
      const stop = deps.sourceKinds.get(source.kind)?.watch?.(source, () => { changed(source); });
      if (stop !== undefined) watching.set(id, { key: watchKey(source), stop });
    }
  };
  const queue = (how: 'check' | 'refresh' | 'restart'): void => {
    if (stopped) return;
    running = running.then(() => check(how)).catch((error: unknown) => { deps.log.warn('sources.live.check-failed', {}, error); });
  };

  queue('refresh');
  const unsubscribe = [
    // a system that connects or goes is watched again from the start; a changed catalog may add or drop kinds
    deps.bus.subscribe('system.status', () => { queue('restart'); }),
    deps.bus.subscribe('capabilities.changed', () => { queue('refresh'); }),
    deps.bus.subscribe('catalog.changed', () => { queue('refresh'); }),
  ];
  const timer = setInterval(() => { queue('check'); }, CHECK_EVERY);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const off of unsubscribe) off();
    for (const watch of watching.values()) watch.stop();
    watching.clear();
    for (const pending of settling.values()) clearTimeout(pending);
    settling.clear();
  };
}

/** What a watch depends on: a change of location or sign-in starts it again. */
function watchKey(source: ContextSourceRecord): string {
  return JSON.stringify([source.kind, source.location, source.connection ?? '']);
}
