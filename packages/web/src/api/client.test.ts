import { describe, expect, it } from 'vitest';
import { API_EPOCH, parseUiVersion, UI_VERSION_HEADER } from '@fnloom/core';
import { createHub, recoverAndReconnect } from './client.ts';
import { UI_HEADER_VALUE, UI_VERSION } from './ui-version.ts';

/** The refusal retry itself is ayepi's (`client({ unauthorized })`, tested there); this is harness's part of it. */
describe('recoverAndReconnect', () => {
  it('reopens the socket only when the tab signed in again, and passes the answer on', async () => {
    let reconnects = 0;
    const socket = { reconnect: () => { reconnects += 1; } };
    expect(await recoverAndReconnect(() => Promise.resolve(true), socket)).toBe(true);
    expect(reconnects).toBe(1);
    expect(await recoverAndReconnect(() => Promise.resolve(false), socket)).toBe(false);
    expect(reconnects).toBe(1);
  });
});

describe('the tokenless client', () => {
  it('refreshes without the expired access token, and a refused refresh is an answer, not another recovery', async () => {
    const seen: Headers[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(input instanceof Request ? input.headers : init?.headers));
      return Promise.resolve(Response.json({ error: { code: 'REFRESH_REFUSED', message: 'sign in again' } }, { status: 401 }));
    };
    let recoveries = 0;
    try {
      const { tokenless, socket } = createHub({ origin: 'http://hub.test', token: () => 'expired', unauthorized: () => { recoveries += 1; return Promise.resolve(true); } });
      const refused = await tokenless.call('refresh', { refresh: 'aus_x.y' }, { transport: 'http' }).then(() => undefined, (error: unknown) => error);
      socket.close();
      expect(refused).toMatchObject({ status: 401 });
    } finally {
      globalThis.fetch = real;
    }
    expect(recoveries).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get('authorization')).toBeNull();
    expect(seen[0]?.get(UI_VERSION_HEADER)).toBe(UI_HEADER_VALUE);
  });
});

describe('the version handshake', () => {
  it('sends this build on every call, beside the sign-in', async () => {
    const seen: Headers[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(input instanceof Request ? input.headers : init?.headers));
      return Promise.resolve(Response.json({ error: { code: 'NOPE', message: 'no' } }, { status: 500 }));
    };
    try {
      const { hub, socket } = createHub({ origin: 'http://hub.test', token: () => 'tok' });
      await hub.call('me', { transport: 'http' }).catch(() => undefined);
      socket.close();
    } finally {
      globalThis.fetch = real;
    }
    expect(seen[0]?.get(UI_VERSION_HEADER)).toBe(UI_HEADER_VALUE);
    expect(seen[0]?.get('authorization')).toBe('Bearer tok');
    expect(parseUiVersion(UI_HEADER_VALUE)).toEqual({ version: UI_VERSION.version, apiEpoch: API_EPOCH, build: UI_VERSION.build });
  });
});
