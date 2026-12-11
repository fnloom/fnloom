/**
 * The warning before disconnecting an account that sources use (Phil, 2026-12-11: "Yes, warn and list them"): the
 * connect page and Settings › Connections ask the hub which of the person's sources sign in with the account; with
 * none it is disconnected at once, as before; with some a confirm lists them and says they pause until the person
 * signs in again, and only "Disconnect" there disconnects it.
 */
import type { ConnectionSource, ConnectionView } from '@fnloom/core';
import { computed, ref, shallowRef } from 'vue';
import type { ConnectionsStore } from './store.ts';

/** An account waiting on the person's answer, and the sources that would pause. */
export interface DisconnectAsk {
  readonly connection: ConnectionView;
  readonly sources: readonly ConnectionSource[];
}

/** The ask-first disconnect: `ask` checks the account's sources, `confirm` disconnects the one asked about. */
export function useDisconnectWarning(store: Pick<ConnectionsStore, 'sourcesUsing'>, disconnect: (connection: ConnectionView) => Promise<void>) {
  const asking = shallowRef<DisconnectAsk | undefined>(undefined);
  /** Reading the account's sources (the Disconnect button waits). */
  const checking = ref(false);
  /** The confirm is open. */
  const open = computed({ get: () => asking.value !== undefined, set: (value: boolean) => { if (!value) { asking.value = undefined; } } });

  async function ask(connection: ConnectionView | undefined): Promise<void> {
    if (connection === undefined) { return; }
    checking.value = true;
    const sources = await store.sourcesUsing(connection.id).finally(() => { checking.value = false; });
    if (sources.length === 0) { await disconnect(connection); return; }
    asking.value = { connection, sources };
  }

  async function confirm(): Promise<void> {
    const asked = asking.value;
    if (asked === undefined) { return; }
    asking.value = undefined;
    await disconnect(asked.connection);
  }

  return { asking, checking, open, ask, confirm };
}

/** The confirm's words: what pauses, and until when. */
export function disconnectWords(asked: DisconnectAsk): string {
  const one = asked.sources.length === 1;
  return `${one ? 'This source signs' : `These ${String(asked.sources.length)} sources sign`} in with this account. ${one ? 'It' : 'They'} will pause until you sign in again.`;
}
