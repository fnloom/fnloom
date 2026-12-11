/** The link a system serves takes calls with top-level keys it doesn't know (link protocol 2). */
import { endpoint, implement, server, spec } from '@ayepi/core';
import { LINK_PROTOCOL, LINK_TOLERANT_PROTOCOL } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tolerantServes } from './link.ts';

const served = spec({ endpoints: { greet: endpoint({ body: z.object({ name: z.string() }), response: z.object({ text: z.string() }), ws: 'gr' }) } });
const app = server(served, [implement(served).handlers({ greet: ({ data }) => ({ text: `hi ${data.name}` }) })]);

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
    expect(await answer(tolerantServes(app, served), frame)).toMatchObject({ $status: 200, data: { text: 'hi Ada' } });
    // a call it knows whole goes as it came
    expect(await answer(tolerantServes(app, served), { id: '2', type: 'gr', data: { name: 'Bo' } })).toMatchObject({ $status: 200, data: { text: 'hi Bo' } });
    expect(LINK_PROTOCOL).toBeGreaterThanOrEqual(LINK_TOLERANT_PROTOCOL);
  });
});
