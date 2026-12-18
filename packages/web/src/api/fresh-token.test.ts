/**
 * The socket opens with a fresh token: an access token that expired while the app was closed is refreshed before the
 * socket's address is built, so the first calls go through instead of failing with "Can't reach the hub" until a
 * Retry. And while the app starts, a call the socket never carried is tried once more.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@ayepi/core';
import type { WebSocketLike } from '@ayepi/core/client';
import { fakeApi, fakeCaller, memoryStore, tokens } from '../test/fakes.ts';
import { SessionKeeper } from '../state/auth.ts';
import { SessionStore } from '../state/session.ts';
import { createHub, type Hub } from './client.ts';
import { freshWebSocket, socketStartup, withStartupRetry, type Startup } from './fresh-token.ts';

/** A WebSocket the test opens, refuses and answers, keeping what was sent on it. */
class FakeSocket extends EventTarget {
  static made: FakeSocket[] = [];
  readonly sent: string[] = [];
  readyState = 0;
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.made.push(this);
  }
  send(frame: string): void { this.sent.push(frame); }
  close(): void { this.drop(); }
  open(): void { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  drop(): void { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  /** Answer every call sent so far with `data`. */
  answer(data: unknown): void {
    for (const raw of this.sent) {
      const id: unknown = Reflect.get(Object(JSON.parse(raw)), 'id');
      if (typeof id === 'string') { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, $status: 200, data }) })); }
    }
  }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); FakeSocket.made = []; });

/** A signed-in tab whose stored access token expires at `expiresIn` from now (negative: already expired). */
function tab(expiresIn: number) {
  const api = fakeApi();
  const now = { at: 1_000_000 };
  const session = new SessionStore(memoryStore(), () => now.at);
  session.keep(tokens({ expiresIn: Math.max(expiresIn, 0) }));
  if (expiresIn < 0) { now.at -= expiresIn; }
  const keeper = new SessionKeeper(api.auth, session, () => now.at);
  const { hub, socket } = createHub({
    origin: 'http://hub.test', token: () => session.accessToken.value, unauthorized: () => keeper.recover(),
    beforeConnect: () => (keeper.due() ? keeper.fresh() : undefined),
  });
  return { api, session, keeper, hub, socket, now };
}

/** The access token a socket's address carries. */
function tokenOf(socket: FakeSocket | undefined): string | null {
  return socket === undefined ? null : new URL(socket.url).searchParams.get('access_token');
}

describe('the socket at startup', () => {
  it('refreshes an expired token before the socket address is built, and the first call goes through', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const t = tab(-60_000);
    const me = t.hub.call('me');
    // no socket yet: it waits for the refresh rather than going out with the expired token
    expect(FakeSocket.made).toHaveLength(0);
    await vi.waitFor(() => { expect(FakeSocket.made).toHaveLength(1); });
    expect(t.api.auth.refresh.calls).toHaveLength(1);
    expect(tokenOf(FakeSocket.made[0])).toBe('access.fresh');
    const socket = FakeSocket.made[0];
    socket?.open();
    socket?.answer(tokens().user);
    await expect(me).resolves.toMatchObject({ id: 'act_ada' });
    t.socket.close();
  });

  it('refreshes a token about to expire too (within the minute)', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const t = tab(30_000);
    void t.hub.call('me').catch(() => undefined);
    await vi.waitFor(() => { expect(FakeSocket.made).toHaveLength(1); });
    expect(t.api.auth.refresh.calls).toHaveLength(1);
    expect(tokenOf(FakeSocket.made[0])).toBe('access.fresh');
    t.socket.close();
  });

  it('connects at once with a fresh token, with no refresh', () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const t = tab(900_000);
    void t.hub.call('me').catch(() => undefined);
    expect(FakeSocket.made).toHaveLength(1);
    expect(tokenOf(FakeSocket.made[0])).toBe('access.token');
    expect(t.api.auth.refresh.calls).toHaveLength(0);
    t.socket.close();
  });

  it('refreshes before reconnecting when the token expired while the tab slept', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const t = tab(900_000);
    void t.hub.call('me').catch(() => undefined);
    FakeSocket.made[0]?.open();
    // the tab sleeps past the token's end; the socket drops and comes back
    t.now.at += 900_000;
    t.socket.reconnect();
    await vi.waitFor(() => { expect(FakeSocket.made).toHaveLength(2); });
    expect(t.api.auth.refresh.calls).toHaveLength(1);
    expect(tokenOf(FakeSocket.made[1])).toBe('access.fresh');
    t.socket.close();
  });

  it('connects anyway when the refresh can’t be had in time, and never connects once closed while waiting', async () => {
    vi.useFakeTimers();
    const made: string[] = [];
    const Base = class implements WebSocketLike {
      constructor(url: string) { made.push(url); }
      send(): void { /* never sent on */ }
      close(): void { /* nothing to close */ }
      addEventListener(): void { /* no events */ }
    };
    const Fresh = freshWebSocket(Base, () => 'ws://hub.test/ws?access_token=new', () => new Promise(() => undefined), 10_000);
    const waiting = new Fresh('ws://hub.test/ws?access_token=old');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(made).toEqual(['ws://hub.test/ws?access_token=new']);
    waiting.close();

    let closed = 0;
    const later = new Fresh('ws://hub.test/ws?access_token=old');
    later.addEventListener('close', () => { closed += 1; });
    later.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(made).toHaveLength(1);
    expect(closed).toBe(1);
  });
});

/** A hub whose `me` caller answers from `answers` in turn (an error is thrown). */
function hubAnswering(answers: unknown[]): { hub: Hub; calls: () => number } {
  let calls = 0;
  const caller = () => ({
    call: () => {
      const next = answers[calls] ?? answers.at(-1);
      calls += 1;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    cancel: () => undefined,
    invalidate: () => undefined,
    pending: 0,
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a hub with only the caller the retry wraps
  return { hub: { caller } as unknown as Hub, calls: () => calls };
}

describe('a call at startup', () => {
  const unreached = (): ApiError => new ApiError(0, 'DISCONNECTED', 'connection closed');

  it('is tried once more after a refresh attempt when the socket never carried it', async () => {
    const { hub, calls } = hubAnswering([unreached(), { ok: true }]);
    let readied = 0;
    const startup: Startup = { starting: () => true, ready: () => { readied += 1; return Promise.resolve(); } };
    await expect(withStartupRetry(hub, startup).caller('me').call()).resolves.toEqual({ ok: true });
    expect(calls()).toBe(2);
    expect(readied).toBe(1);
  });

  it('still says the hub is out of reach when it really is (one retry only)', async () => {
    const { hub, calls } = hubAnswering([unreached()]);
    const startup: Startup = { starting: () => true, ready: () => Promise.resolve() };
    await expect(withStartupRetry(hub, startup).caller('me').call()).rejects.toMatchObject({ status: 0 });
    expect(calls()).toBe(2);
  });

  it('is not tried again once the app started, nor for an answer the hub gave', async () => {
    const started = hubAnswering([unreached()]);
    await expect(withStartupRetry(started.hub, { starting: () => false, ready: () => Promise.resolve() }).caller('me').call()).rejects.toMatchObject({ status: 0 });
    expect(started.calls()).toBe(1);
    const refused = hubAnswering([new ApiError(403, 'FORBIDDEN', 'no')]);
    await expect(withStartupRetry(refused.hub, { starting: () => true, ready: () => Promise.resolve() }).caller('me').call()).rejects.toMatchObject({ status: 403 });
    expect(refused.calls()).toBe(1);
  });

  it('is starting until the socket first opens, and gets ready by refreshing then waiting for the socket', async () => {
    vi.useFakeTimers();
    let state: 'closed' | 'connecting' | 'open' = 'connecting';
    const listeners = new Set<(s: typeof state) => void>();
    const socket = { get state() { return state; }, onState: (cb: (s: typeof state) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; } };
    const refresh = fakeCaller<'refresh'>(() => Promise.resolve(tokens()));
    const startup = socketStartup(socket, () => refresh.call({ refresh: 'r' }), 5_000);
    expect(startup.starting()).toBe(true);
    let ready = false;
    void startup.ready().then(() => { ready = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh.calls).toHaveLength(1);
    expect(ready).toBe(false);
    state = 'open';
    for (const cb of [...listeners]) { cb('open'); }
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    expect(startup.starting()).toBe(false);
  });
});
