/** What the hub may send a system on each link protocol. */
import { endpoint, spec, type AnySpec } from '@ayepi/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { dropUnknownKeys, fitLinkBody, hubLinkSpec, LINK_PROTOCOL_MIN, LINK_PROTOCOLS, LINK_TOLERANT_PROTOCOL, LINK_V1_BODY_KEYS, LINK_V1_HUB_BODY_KEYS, refusedUnknownKey, systemLinkSpec } from './link.ts';

describe('link protocols', () => {
  it('still speaks protocol 1, which every system published up to 0.11 speaks', () => {
    expect(LINK_PROTOCOL_MIN).toBe(1);
    expect(LINK_PROTOCOLS.max).toBeGreaterThanOrEqual(LINK_TOLERANT_PROTOCOL);
  });

  it.each([['system', systemLinkSpec, LINK_V1_BODY_KEYS], ['hub', hubLinkSpec, LINK_V1_HUB_BODY_KEYS]] as const)('keeps every endpoint and key a protocol-1 %s has: it is sent nothing it can not take', (_side, served: AnySpec, table) => {
    const bodies = new Map<string, unknown>(Object.entries(served.endpoints).map(([name, def]) => [name, 'body' in def.cfg ? def.cfg.body : undefined]));
    for (const [name, keys] of Object.entries(table)) {
      const body = bodies.get(name);
      expect(bodies.has(name), name).toBe(true);
      if (keys === null) continue;
      expect(body, name).toBeInstanceOf(z.ZodObject);
      if (body instanceof z.ZodObject) expect(Object.keys(body.shape), name).toEqual(expect.arrayContaining([...keys]));
    }
  });

  it('sends a protocol-1 system only the keys it knows, and none of the endpoints added since', () => {
    const body = { run: 'run_1', fn: 'install', args: {}, user: { id: 'act_a', hourCycle: 'h23' }, inChat: true, connection: { id: 'cnx_1' } };
    expect(fitLinkBody(1, 'preview', body)).toEqual({ data: { run: 'run_1', fn: 'install', args: {}, user: { id: 'act_a', hourCycle: 'h23' } } });
    expect(fitLinkBody(1, 'deadline', { run: 'run_1', at: null })).toBeUndefined();
    expect(fitLinkBody(1, 'configAction', { action: 'a', input: {}, actor: 'act_a' })).toBeUndefined();
    // a body that is not an object is passed as it is: its schema alone checks it
    expect(fitLinkBody(1, 'event', { type: 'x' })).toEqual({ data: { type: 'x' } });
    expect(fitLinkBody(LINK_TOLERANT_PROTOCOL, 'preview', body)).toEqual({ data: body });
  });

  it('sends neither side of protocol 1 anything of hub events: the endpoints and the manifest\'s new keys are left out', () => {
    expect(fitLinkBody(1, 'hubEvents', { consumer: 'system:x', events: [] })).toBeUndefined();
    expect(fitLinkBody(1, 'eventsOn', { on: [] })).toBeUndefined();
    expect(fitLinkBody(1, 'emitEvents', { events: [] }, LINK_V1_HUB_BODY_KEYS)).toBeUndefined();
    const fitted = fitLinkBody(1, 'manifest', { name: 'x', events: [], emits: [{ name: 'a.b' }], listens: ['hub/run.settled'] }, LINK_V1_HUB_BODY_KEYS);
    expect(fitted).toEqual({ data: { name: 'x', events: [] } });
    // protocol 2 sends them whole: a hub that doesn't know them drops them (`dropUnknownKeys`)
    const drop = dropUnknownKeys(spec({ endpoints: { manifest: endpoint({ body: z.object({ name: z.string() }), ws: 'mf' }) } }));
    expect(JSON.parse(drop(JSON.stringify({ type: 'mf', id: '1', data: { name: 'x', emits: [], listens: [] } })))).toEqual({ type: 'mf', id: '1', data: { name: 'x' } });
  });

  it('sends a protocol-1 hub only the keys it knows', () => {
    expect(fitLinkBody(1, 'startRun', { fn: 'a/b', args: {}, key: 'k', timeZone: 'Europe/Paris' }, LINK_V1_HUB_BODY_KEYS)).toEqual({ data: { fn: 'a/b', args: {}, key: 'k' } });
    expect(fitLinkBody(1, 'hubMcps', {}, LINK_V1_HUB_BODY_KEYS)).toBeUndefined();
    expect(refusedUnknownKey(Object.assign(new Error('key "machine" does not belong to this endpoint'), { code: 'VALIDATION' }))).toBe(true);
    expect(refusedUnknownKey(new Error('no'))).toBe(false);
  });

  it('drops the top-level keys an endpoint does not take from a call frame, and leaves every other frame alone', () => {
    const fit = dropUnknownKeys(hubLinkSpec);
    expect(JSON.parse(fit(JSON.stringify({ id: '1', type: 'sru', data: { fn: 'a/b', args: {}, key: 'k', later: 1 } })))).toEqual({ id: '1', type: 'sru', data: { fn: 'a/b', args: {}, key: 'k' } });
    const whole = JSON.stringify({ id: '2', type: 'sru', data: { fn: 'a/b', args: {}, key: 'k' } });
    expect(fit(whole)).toBe(whole);
    for (const other of [JSON.stringify({ id: '3', $status: 200, data: { x: 1 } }), JSON.stringify({ id: '4', type: 'elsewhere', data: { x: 1 } }), 'not json']) expect(fit(other)).toBe(other);
  });
});
