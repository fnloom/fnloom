/** The link a system serves takes calls with top-level keys it doesn't know, and what it sends fits the hub (link protocol 2). */
import { client, endpoint, implement, server, spec, type ClientWs } from '@ayepi/core';
import { Hello, hubLinkSpec, LINK_PROTOCOL, LINK_PROTOCOLS, LINK_TOLERANT_PROTOCOL, LINK_V1_HUB_BODY_KEYS, MAIN_INSTANCE, QualifiedName, StartAsOwner, SystemName, type HubLinkSpec } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { protocolHub } from './link.ts';

const served = spec({ endpoints: { greet: endpoint({ body: z.object({ name: z.string() }), response: z.object({ text: z.string() }), ws: 'gr' }) } });
const handlers = implement(served).handlers({ greet: ({ data }) => ({ text: `hi ${data.name}` }) });
const app = server(served, [handlers]);
/** What the runtime serves the hub with (`Runtime.server`): ayepi's `unknownKeys: 'strip'`. */
const tolerant = server(served, [handlers], { unknownKeys: 'strip' });

/** Send one frame to `serves` and return the frame it answers with. */
async function answer(serves: Pick<typeof app, 'ws'>, frame: unknown): Promise<Record<string, unknown>> {
  const out: string[] = [];
  const conn = serves.ws.open((sent) => { out.push(sent); }, new Request('http://system/link'));
  await serves.ws.message(conn, JSON.stringify(frame));
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  serves.ws.close(conn);
  return z.record(z.string(), z.unknown()).parse(JSON.parse(out.at(-1) ?? '{}'));
}

describe('the served link', () => {
  it('drops a top-level key it does not know instead of refusing the call', async () => {
    const frame = { id: '1', type: 'gr', data: { name: 'Ada', inChat: true } };
    // ayepi alone refuses it: what a system built with an older SDK answers
    expect(await answer(app, frame)).toMatchObject({ $status: 400 });
    expect(await answer(app, frame)).toMatchObject({ $status: 400, $code: 'VALIDATION', data: { issues: [{ code: 'unrecognized_keys', keys: ['inChat'] }] } });
    expect(await answer(tolerant, frame)).toMatchObject({ $status: 200, data: { text: 'hi Ada' } });
    // a call it knows whole goes as it came
    expect(await answer(tolerant, { id: '2', type: 'gr', data: { name: 'Bo' } })).toMatchObject({ $status: 200, data: { text: 'hi Bo' } });
    expect(LINK_PROTOCOL).toBeGreaterThanOrEqual(LINK_TOLERANT_PROTOCOL);
  });
});

/**
 * A hub's link over an in-process socket with only `hello`, `prove` and `startRun`: on protocol 1 (a 0.11 hub) each
 * body takes only the keys that hub has, so ayepi refuses another key as such a hub does.
 */
function hubRig(protocol: 1 | 2) {
  const fit = <T extends z.ZodObject>(name: string, body: T): z.ZodObject => {
    if (protocol === 2) return body;
    const mask: Record<string, true> = Object.fromEntries((LINK_V1_HUB_BODY_KEYS[name] ?? []).map((key) => [key, true]));
    return body.pick(mask);
  };
  const said = z.record(z.string(), z.unknown());
  const hubSpec = spec({
    endpoints: {
      hello: endpoint({ body: fit('hello', Hello), response: said, ws: 'hi' }),
      prove: endpoint({ body: fit('prove', z.object({ signature: z.string() })), response: said, ws: 'pr' }),
      startRun: endpoint({ body: fit('startRun', StartAsOwner), response: said, ws: 'sru' }),
    },
  });
  const got: Array<{ name: string; data: Record<string, unknown> }> = [];
  const hub = server(hubSpec, [implement(hubSpec).handlers({
    hello: ({ data }) => { got.push({ name: 'hello', data }); return { kind: 'challenge', nonce: 'n' }; },
    // a 0.11 hub with one protocol says none in its welcome
    prove: ({ data }) => { got.push({ name: 'prove', data }); return protocol === 1 ? {} : { protocol: 2 }; },
    startRun: ({ data }) => { got.push({ name: 'startRun', data }); return { run: 'run_1' }; },
  })]);
  let deliver: (frame: string) => void = () => undefined;
  const conn = hub.ws.open((frame) => { deliver(frame); }, new Request('http://hub/link'));
  const ws: ClientWs = { send: (frame) => { void hub.ws.message(conn, frame); }, onMessage: (cb) => { deliver = cb; } };
  return { got, link: protocolHub(client<HubLinkSpec>({ baseUrl: 'http://hub', manifest: hubLinkSpec, ws, prefer: 'ws' })) };
}

const HELLO = {
  protocol: LINK_PROTOCOL, protocols: LINK_PROTOCOLS, sdk: '0.12.0', name: SystemName.parse('notes'), version: '1.0.0', instance: MAIN_INSTANCE, boot: 'b',
  publicKey: 'k', manifestHash: 'h', machine: 'laptop',
};
const START = { fn: QualifiedName.parse('notes/sync'), args: {}, key: 'k1', timeZone: 'Europe/Paris' };

describe('the hub, as this SDK calls it', () => {
  it('fits a 0.11 hub (link protocol 1): hello again without the keys it lacks, then only what it has', async () => {
    const { got, link } = hubRig(1);
    expect(await link.call('hello', HELLO)).toMatchObject({ kind: 'challenge' });
    expect(got.map((call) => call.name)).toEqual(['hello']);
    expect(got[0]?.data).not.toHaveProperty('machine');
    await link.call('prove', { signature: 's' });
    await link.call('startRun', START);
    expect(got.at(-1)?.data).toEqual({ fn: 'notes/sync', args: {}, key: 'k1' });
    // an endpoint added since protocol 1 is refused before it goes
    await expect(link.call('hubMcps', {})).rejects.toThrow('link protocol 1');
  });

  it('sends a hub on protocol 2 every key', async () => {
    const { got, link } = hubRig(2);
    await link.call('hello', HELLO);
    expect(got[0]?.data).toMatchObject({ machine: 'laptop' });
    await link.call('prove', { signature: 's' });
    await link.call('startRun', START);
    expect(got.at(-1)?.data).toMatchObject({ timeZone: 'Europe/Paris' });
  });
});
