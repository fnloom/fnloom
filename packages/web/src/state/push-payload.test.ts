/** The service worker's reading of a push: no zod, yet the same answer as the payload's zod schema. */
import { describe, expect, it } from 'vitest';
import { isPushPayload, readPushPayload } from './push-payload.ts';
import { PushPayloadSchema } from './push-schema.ts';

const BASE = { id: 'ntf_1', title: 'Hub: Approve fs/bash?', body: 'A run waits.', link: { run: 'run_1' }, reason: 'approval-needed' };
const NOTICE = { inbox: true, actions: [{ id: 'yes', title: 'Yes' }], reply: true, token: 'tok', requireInteraction: true, silent: false, renotify: true, image: '/_files/a', icon: '/_files/b' };

/** Payloads the hub sends (`hub/src/api/push.ts`), each of which the worker must show. */
const GOOD: readonly unknown[] = [
  BASE,
  { ...BASE, also: { label: 'History', link: { page: { system: 'schedule', segment: 'item' } } }, key: 'schedule:s/weekly', tone: 'ok' },
  { ...BASE, tone: 'failed' },
  { ...BASE, reason: 'chat-notice', link: { session: 'ses_1' }, notice: NOTICE },
  { ...BASE, reason: 'chat-notice', link: { session: 'ses_1' }, notice: { inbox: false, actions: [], reply: false } },
];

/** Payloads that are not a push the hub sent: the worker drops each. */
const BAD: readonly unknown[] = [
  undefined, null, 'text', 42, [], {},
  { title: 'no id' },
  { ...BASE, id: '' },
  { ...BASE, id: 7 },
  { ...BASE, title: undefined },
  { ...BASE, body: null },
  { ...BASE, link: 'run_1' },
  { ...BASE, link: undefined },
  { ...BASE, key: '' },
  { ...BASE, key: 3 },
  { ...BASE, tone: 'loud' },
  { ...BASE, also: { label: '', link: { run: 'run_2' } } },
  { ...BASE, also: { label: 'History' } },
  { ...BASE, notice: { ...NOTICE, inbox: 'yes' } },
  { ...BASE, notice: { ...NOTICE, actions: [{ id: 'yes' }] } },
  { ...BASE, notice: { ...NOTICE, actions: 'yes' } },
  { ...BASE, notice: { ...NOTICE, token: 5 } },
  { ...BASE, notice: { ...NOTICE, silent: 'no' } },
  { ...BASE, notice: { ...NOTICE, reply: undefined } },
];

describe('readPushPayload', () => {
  it('takes every push the hub sends, as the zod schema does', () => {
    for (const payload of GOOD) {
      expect(PushPayloadSchema.safeParse(payload).success, JSON.stringify(payload)).toBe(true);
      expect(isPushPayload(payload), JSON.stringify(payload)).toBe(true);
      expect(readPushPayload(() => payload)).toBe(payload);
    }
  });

  it('drops what is not a push, as the zod schema does', () => {
    for (const payload of BAD) {
      expect(PushPayloadSchema.safeParse(payload).success, JSON.stringify(payload)).toBe(false);
      expect(isPushPayload(payload), JSON.stringify(payload)).toBe(false);
      expect(readPushPayload(() => payload)).toBeUndefined();
    }
  });

  it('drops a push that is not JSON instead of throwing in the worker', () => {
    expect(readPushPayload(() => JSON.parse('not json'))).toBeUndefined();
    expect(readPushPayload(() => { throw new TypeError('no data'); })).toBeUndefined();
  });
});
