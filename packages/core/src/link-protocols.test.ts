/** What the hub may send a system on each link protocol. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fitLinkBody, LINK_PROTOCOL_MIN, LINK_PROTOCOLS, LINK_TOLERANT_PROTOCOL, LINK_V1_BODY_KEYS, systemLinkSpec } from './link.ts';

describe('link protocols', () => {
  it('still speaks protocol 1, which every system published up to 0.11 speaks', () => {
    expect(LINK_PROTOCOL_MIN).toBe(1);
    expect(LINK_PROTOCOLS.max).toBeGreaterThanOrEqual(LINK_TOLERANT_PROTOCOL);
  });

  it('keeps every endpoint and key protocol 1 has: a protocol-1 system is sent nothing it can not take', () => {
    const bodies = new Map<string, unknown>(Object.entries(systemLinkSpec.endpoints).map(([name, def]) => [name, 'body' in def.cfg ? def.cfg.body : undefined]));
    for (const [name, keys] of Object.entries(LINK_V1_BODY_KEYS)) {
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
});
