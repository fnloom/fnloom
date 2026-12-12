/**
 * Reading a served model list up to a cap (`sync.ts` `readCapped`): a list said or found to be larger is refused, and its
 * body is let go even when letting go fails.
 */
import { describe, expect, it } from 'vitest';
import { readCapped } from './sync.ts';

/** A body that streams `chunks`, and whose cancel throws (a socket that already broke). */
function brokenBody(chunks: readonly string[]): { stream: ReadableStream<Uint8Array>; cancelled: () => number } {
  let cancels = 0;
  let next = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[next++];
      if (chunk === undefined) controller.close(); else controller.enqueue(new TextEncoder().encode(chunk));
    },
    cancel() { cancels += 1; throw new Error('socket gone'); },
  });
  return { stream, cancelled: () => cancels };
}

const MIB = 1024 * 1024;

describe('reading a list up to its cap', () => {
  it('refuses a list whose length says it is too large, letting the body go even when that fails', async () => {
    const body = brokenBody(['x']);
    const response = new Response(body.stream, { headers: { 'content-length': String(3 * MIB) } });
    await expect(readCapped(response, 2 * MIB)).rejects.toThrow('the list is larger than 2 MiB');
    expect(body.cancelled()).toBe(1);
  });

  it('refuses a list that grows past the cap as it streams, letting the reader go even when that fails', async () => {
    const body = brokenBody(['a'.repeat(6), 'b'.repeat(6)]);
    await expect(readCapped(new Response(body.stream), 10)).rejects.toThrow('the list is larger than 0 MiB');
    expect(body.cancelled()).toBe(1);
  });

  it('reads a list within the cap whole', async () => {
    const body = brokenBody(['ab', 'cd']);
    expect(new TextDecoder().decode(await readCapped(new Response(body.stream), 10))).toBe('abcd');
    expect(body.cancelled()).toBe(0);
  });
});
