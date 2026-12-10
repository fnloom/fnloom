/**
 * An open chat's live subscription survives the socket dropping: the thread subscribes once (`ThreadStore.open`
 * keeps it), and the hub client's socket sends every subscription it holds again each time it reconnects, so the
 * chat hears the session's events after a drop without subscribing again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionId } from '@fnloom/core';
import { z } from 'zod';
import { sessionEvents } from '../chat/api.ts';
import { createHub } from './client.ts';

/** A WebSocket the test opens and drops, keeping what was sent on it. */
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
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); FakeSocket.made = []; });

/** The session subscriptions sent on a socket. */
function subscriptions(socket: FakeSocket | undefined): unknown[] {
  const Frame = z.object({ sub: z.string().optional(), params: z.unknown() });
  return (socket?.sent ?? []).map((frame) => Frame.parse(JSON.parse(frame))).filter((f) => f.sub !== undefined).map((f) => f.params);
}

describe('a chat’s live subscription', () => {
  it('is sent again on the new socket after the old one dropped', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const { hub } = createHub({ origin: 'http://hub.test', token: () => 'tok' });
    const session = SessionId.parse('ses_1');
    const stop = sessionEvents(hub)(session, () => undefined);
    const first = FakeSocket.made[0];
    first?.open();
    expect(subscriptions(first)).toEqual([expect.objectContaining({ session })]);
    // the phone drops the line; the socket reconnects by itself after its backoff
    first?.drop();
    await vi.advanceTimersByTimeAsync(20_000);
    const second = FakeSocket.made.at(-1);
    expect(second).not.toBe(first);
    second?.open();
    expect(subscriptions(second)).toEqual([expect.objectContaining({ session })]);
    stop();
  });
});
