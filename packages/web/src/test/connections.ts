/**
 * Fake connection callers: one per-person system (`calendar`, an OAuth flow) whose page the test sets up, ready or
 * not. `connect` answers a sign-in address; changes and disconnecting edit the page in memory.
 */
import { ActorId, ConnectDecl, ConnectionId, SystemName, type CodeSignInStatus, type ConnectionSource, type ConnectionView, type ConnectPage } from '@fnloom/core';
import { fakeCaller } from './fakes.ts';

/** The fake system's declaration: three fns, one off and two that ask first. */
export const CALENDAR_DECL: ConnectDecl = ConnectDecl.parse({
  title: 'Calendar',
  description: 'Connect your calendar.',
  icon: 'calendar',
  how: { flow: 'oauth' },
  settings: { name: 'obj', props: { defaultCalendar: { type: { name: 'optional', generic: { T: { name: 'text' } } } } } },
  fns: { list_events: { on: true, ask: false }, create_event: { on: true, ask: true }, delete_event: { on: false, ask: true } },
});

/** A connection of the fake system, connected and owned by `owner`. */
export function calendarConnection(owner = 'act_me', change: Partial<ConnectionView> = {}): ConnectionView {
  return {
    id: ConnectionId.parse(`cnx_${owner}`), system: SystemName.parse('calendar'), owner: ActorId.parse(owner), status: 'connected',
    account: { label: `${owner}@example.com` }, settings: {}, fns: {}, share: { visibility: 'private', with: [] },
    createdAt: 1_000, updatedAt: 1_000, ...change,
  };
}

/** What the fake `connectCodeStatus` answers now (a test moves it on). */
export const codeAnswer: { now: CodeSignInStatus } = { now: { status: 'waiting' } };

/**
 * Fake `connectPages`, `connect`, `updateConnection` and `disconnect`, over one page (and the source sign-in callers,
 * answering nothing much). `sources`: the person's sources that sign in with each account (`connectionSources`).
 */
export function fakeConnectionsApi(page: Partial<ConnectPage> = {}, sources: Readonly<Record<string, readonly ConnectionSource[]>> = {}) {
  let held: ConnectPage = { system: SystemName.parse('calendar'), decl: CALENDAR_DECL, ready: true, connections: [], ...page };
  return {
    connectPages: fakeCaller<'connectPages'>(() => Promise.resolve([held])),
    connect: fakeCaller<'connect'>(() => Promise.resolve({ url: 'https://accounts.example.com/sign-in' })),
    connectSource: fakeCaller<'connectSource'>(() => Promise.resolve({ url: 'https://accounts.example.com/sign-in' })),
    connectToken: fakeCaller<'connectToken'>(() => Promise.reject(new Error('no tokens here'))),
    signInWays: fakeCaller<'signInWays'>(() => Promise.resolve({ fnloom: true, hub: false })),
    sourceConnections: fakeCaller<'sourceConnections'>(() => Promise.resolve([])),
    /** A code sign-in: the code, then waiting until a test sets `codeAnswer` (connected, failed…). */
    connectCode: fakeCaller<'connectCode'>(() => Promise.resolve({
      id: ConnectionId.parse('cnx_code1'), userCode: 'BCDF-GHJK', verificationUri: 'https://fnloom.com/connect/code',
      verificationUriComplete: 'https://fnloom.com/connect/code?code=BCDF-GHJK', expiresAt: Date.now() + 600_000,
    })),
    connectCodeStatus: fakeCaller<'connectCodeStatus'>(() => Promise.resolve(codeAnswer.now)),
    cancelConnectCode: fakeCaller<'cancelConnectCode'>(() => Promise.resolve({ ok: true })),
    updateConnection: fakeCaller<'updateConnection'>(({ connection, settings, fns, share, name, isDefault }) => {
      const found = held.connections.find((c) => c.id === connection);
      if (found === undefined) { return Promise.reject(new Error('no such connection')); }
      const next: ConnectionView = {
        ...found, ...(settings === undefined ? {} : { settings }), ...(fns === undefined ? {} : { fns }),
        ...(share === undefined ? {} : { share: { visibility: share.visibility, with: share.with.map((id) => ActorId.parse(id)) } }),
        ...(name === undefined || name === null ? {} : { name }), ...(isDefault === true ? { isDefault: true } : {}),
        updatedAt: found.updatedAt + 1,
      };
      if (name === null) { delete next.name; }
      held = { ...held, connections: held.connections.map((c) => (c.id === connection ? next : isDefault === true && c.owner === next.owner ? { ...c, isDefault: false } : c)) };
      return Promise.resolve(next);
    }),
    connectionSources: fakeCaller<'connectionSources'>(({ connection }) => Promise.resolve([...(sources[connection] ?? [])])),
    disconnect: fakeCaller<'disconnect'>(({ connection }) => {
      const gone = held.connections.find((c) => c.id === connection);
      held = { ...held, connections: held.connections.filter((c) => c.id !== connection) };
      // the default went: the newest of the owner's other accounts becomes it
      const next = gone?.isDefault === true ? held.connections.filter((c) => c.owner === gone.owner).sort((a, b) => b.createdAt - a.createdAt)[0] : undefined;
      if (next !== undefined) { held = { ...held, connections: held.connections.map((c) => (c.id === next.id ? { ...c, isDefault: true } : c)) }; }
      return Promise.resolve({ ok: true });
    }),
  };
}
