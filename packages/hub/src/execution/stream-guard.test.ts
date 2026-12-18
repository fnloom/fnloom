/**
 * The stream guard: a tool call whose arguments run blank is stopped there and finished with a note the model reads
 * as that call's error; one cut off by the output limit is finished the same way instead of reaching aeye as
 * `length`; blank text ends the answer; and a healthy stream passes unchanged.
 */
import type { Chunk, Request, Response, Streamer, ToolCall } from '@aeye/core';
import { describe, expect, it } from 'vitest';
import { failureKind, isTransient, ModelStreamTimeout } from './failures.ts';
import { BlankRun, guardStream, STOPPED_HEAD, stoppedArguments, waitNote, type StallWait } from './stream-guard.ts';

const REQUEST: Request = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 500 };

/** A streamer over fixed chunks that says whether it was left early. */
function scripted(chunks: Chunk[]): { streamer: Streamer<object, object>; pulled: () => number; closedEarly: () => boolean } {
  let pulled = 0;
  let finished = false;
  let closed = false;
  const streamer: Streamer<object, object> = async function* fake(): AsyncGenerator<Chunk, Response> {
    try {
      for (const chunk of chunks) { pulled += 1; yield chunk; }
      finished = true;
      return { content: '', finishReason: 'stop', model: 'fake' };
    } finally {
      closed = !finished;
    }
  };
  return { streamer, pulled: () => pulled, closedEarly: () => closed };
}

async function collect(streamer: Streamer<object, object>, request: Request = REQUEST): Promise<Chunk[]> {
  const out: Chunk[] = [];
  for await (const chunk of streamer(request, {}, {})) out.push(chunk);
  return out;
}

/** A provider's growing call: its whole arguments so far in each chunk (as aeye's providers stream them; a copy per chunk here, as the chunks are made up front). */
function growing(id: string, name: string, pieces: string[], end: 'finish' | 'length' | 'none' = 'finish'): Chunk[] {
  const call: ToolCall = { id, name, arguments: '' };
  const chunks: Chunk[] = [];
  pieces.forEach((piece, i) => {
    call.arguments += piece;
    chunks.push(i === 0 ? { toolCallNamed: { ...call } } : { toolCallArguments: { ...call } });
  });
  if (end === 'finish') chunks.push({ toolCall: { ...call } }, { finishReason: 'tool_calls' });
  if (end === 'length') chunks.push({ finishReason: 'length' }, { toolCall: { ...call } }, { usage: { text: { output: 500 } } });
  return chunks;
}

describe('BlankRun', () => {
  it('counts blanks and their JSON escapes at the end of a growing text', () => {
    const run = new BlankRun();
    expect(run.read('{"a": "x  ')).toBe(2);
    expect(run.read('{"a": "x  \\n\\n\\t')).toBe(5);
    expect(run.read('{"a": "x  \\n\\n\\t y')).toBe(0);
    expect(run.read('{"a": "x  \\n\\n\\t y\\"   ')).toBe(3);
    expect(new BlankRun().read('  \n', true)).toBe(3);
  });

  it('keeps the run it last read, and starts over when the text it is given is shorter', () => {
    const run = new BlankRun();
    expect(run.run).toBe(0);
    run.read('{"a": "x   ');
    expect(run.run).toBe(3);
    // a shorter text is a new one: read from its start
    expect(run.read('{"b": " ')).toBe(1);
    expect(run.run).toBe(1);
  });
});

describe('guardStream', () => {
  it('passes a healthy stream through unchanged', async () => {
    const chunks = [{ content: 'Hello  ' }, { content: 'there.' }, ...growing('c1', 'save', ['{"a":', ' 1}'])];
    const { streamer } = scripted(chunks);
    expect(await collect(guardStream(streamer, { blankRun: 100 }))).toEqual(chunks);
  });

  it('stops a tool call whose arguments run blank and finishes it with a note', async () => {
    const pieces = ['{"draft": {"name": "x",', ...Array.from({ length: 40 }, () => ' '.repeat(10)), '"never": 1}}'];
    const inner = scripted(growing('c1', 'set', pieces));
    const out = await collect(guardStream(inner.streamer, { blankRun: 200 }));
    // stopped after 200 blanks (20 pieces), long before the provider's 40, and the provider's stream was left
    expect(inner.pulled()).toBe(21);
    expect(inner.closedEarly()).toBe(true);
    const last = out.at(-1);
    expect(last?.finishReason).toBe('tool_calls');
    expect(last?.toolCall?.id).toBe('c1');
    expect(last?.toolCall?.arguments.startsWith('Stopped by the hub: these arguments ran into 200 blank characters')).toBe(true);
    expect(last?.toolCall?.arguments).toContain('It began: {"draft": {"name": "x",');
    // the stopped arguments are short (the note and a head), and not JSON: the call fails back to the model
    expect(last?.toolCall?.arguments.length).toBeLessThan(STOPPED_HEAD + 400);
    expect(() => { JSON.parse(last?.toolCall?.arguments ?? ''); }).toThrow();
  });

  it('counts escaped newlines inside a string as blank', async () => {
    const inner = scripted(growing('c1', 'set', ['{"sql": "select', ...Array.from({ length: 30 }, () => '\\n'.repeat(10))]));
    const out = await collect(guardStream(inner.streamer, { blankRun: 100 }));
    expect(out.at(-1)?.toolCall?.arguments).toMatch(/^Stopped by the hub/);
  });

  it('finishes a call the output limit cut off instead of passing on length', async () => {
    const inner = scripted(growing('c1', 'set', ['{"draft": {"rows": [1, 2,', ' 3, 4'], 'length'));
    const out = await collect(guardStream(inner.streamer, { blankRun: 100 }));
    expect(out.some((chunk) => chunk.finishReason === 'length')).toBe(false);
    expect(out.find((chunk) => chunk.finishReason !== undefined)?.finishReason).toBe('tool_calls');
    const finished = out.filter((chunk) => chunk.toolCall !== undefined);
    // one finish for the call: the guard's (the provider's own late finish with the cut arguments is dropped)
    expect(finished).toHaveLength(1);
    expect(finished[0]?.toolCall?.arguments).toBe(stoppedArguments('length', '{"draft": {"rows": [1, 2, 3, 4', { blankRun: 100, maxTokens: 500 }));
    expect(finished[0]?.toolCall?.arguments).toContain('output limit (500 tokens)');
    // what came after (the usage) still goes out
    expect(out.at(-1)?.usage).toEqual({ text: { output: 500 } });
  });

  it('leaves length alone when no call is open (a text answer that ran out)', async () => {
    const chunks: Chunk[] = [{ content: 'A long answer' }, { finishReason: 'length' }];
    const { streamer } = scripted(chunks);
    expect(await collect(guardStream(streamer, { blankRun: 100 }))).toEqual(chunks);
  });

  it('ends an answer whose text runs blank', async () => {
    const inner = scripted([{ content: 'Here it is.' }, ...Array.from({ length: 30 }, () => ({ content: '\n'.repeat(10) })), { content: 'never' }]);
    const out = await collect(guardStream(inner.streamer, { blankRun: 100 }));
    expect(inner.closedEarly()).toBe(true);
    expect(out.at(-1)?.finishReason).toBe('stop');
    expect(out.map((chunk) => chunk.content ?? '').join('')).not.toContain('never');
  });
});

/**
 * A provider that sends `before`, then goes quiet until its request is aborted (it then fails as an aborted request
 * does); `pause` ms between chunks. It says whether the request it was given was aborted, and why.
 */
function quiet(before: Chunk[], pause = 0): { streamer: Streamer<object, object>; abortedWith: () => unknown } {
  let reason: unknown;
  const streamer: Streamer<object, object> = async function* fake(_request, _ctx, _metadata, signal): AsyncGenerator<Chunk, Response> {
    for (const chunk of before) {
      if (pause > 0) await new Promise((resolve) => { setTimeout(resolve, pause); });
      yield chunk;
    }
    await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => { reason = signal.reason; resolve(); }, { once: true }); });
    throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
  };
  return { streamer, abortedWith: () => reason };
}

const WAIT: StallWait = { firstToken: 60, gap: 60, retries: 1, note: 0 };

describe('the stream guard with a model that goes quiet', () => {
  it('stops a call that sends nothing within the first-token wait, aborting its request, as a timeout', async () => {
    const inner = quiet([]);
    const error = await collect(guardStream(inner.streamer, { blankRun: 100, stall: () => WAIT })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelStreamTimeout);
    expect(error).toMatchObject({ phase: 'first', retries: 1 });
    // the provider's request was aborted with the stall, so its records close as timed out
    expect(inner.abortedWith()).toBe(error);
    expect(failureKind(error)).toBe('timeout');
    expect(isTransient(failureKind(error))).toBe(true);
    expect(error instanceof Error ? error.message : '').toMatch(/^The model didn't answer in .+, so the hub stopped waiting\. Try again, or pick another model/);
  });

  it('stops a call that goes quiet part way after the gap, keeping what it sent', async () => {
    const inner = quiet([{ content: 'Half an ' }]);
    const out: Chunk[] = [];
    const error = await (async () => { for await (const chunk of guardStream(inner.streamer, { blankRun: 100, stall: () => WAIT })(REQUEST, {}, {})) out.push(chunk); })().catch((e: unknown) => e);
    expect(out).toEqual([{ content: 'Half an ' }]);
    expect(error).toMatchObject({ name: 'ModelStreamTimeout', phase: 'gap' });
  });

  it('lets a slow but steady stream through: each chunk starts the gap again', async () => {
    const chunks: Chunk[] = [{ content: 'a' }, { content: 'b' }, { content: 'c' }, { finishReason: 'stop' }];
    const { streamer } = scripted(chunks);
    const steady: Streamer<object, object> = async function* slow(request, ctx, metadata, signal): AsyncGenerator<Chunk, Response> {
      const inner = streamer(request, ctx, metadata, signal);
      for (;;) {
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        const item = await inner.next();
        if (item.done === true) return item.value;
        yield item.value;
      }
    };
    // 4 chunks 30 ms apart: 120 ms in all, past a 60 ms wait, but never 60 ms without one
    expect(await collect(guardStream(steady, { blankRun: 100, stall: () => WAIT }))).toEqual(chunks);
  });

  it('waits no limit at 0, and does not time a call held up by something that says so itself', async () => {
    const off = quiet([]);
    const controller = new AbortController();
    const pending = (async () => { for await (const _ of guardStream(off.streamer, { blankRun: 100, stall: () => ({ ...WAIT, firstToken: 0 }) })(REQUEST, {}, {}, controller.signal)) { /* nothing comes */ } })().catch((e: unknown) => e);
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    controller.abort('cancel');
    // stopped by its caller, not the guard
    expect(off.abortedWith()).toBe('cancel');
    expect(await pending).not.toBeInstanceOf(ModelStreamTimeout);

    let held = true;
    const gpu = quiet([{ content: 'Warm now.' }]);
    const started = Date.now();
    setTimeout(() => { held = false; }, 150);
    const error = await collect(guardStream(gpu.streamer, { blankRun: 100, stall: () => WAIT, heldUp: () => held })).catch((e: unknown) => e);
    // the first chunk came at once; the gap ran only once nothing held it up
    expect(error).toMatchObject({ phase: 'gap' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it('tells the run what the call waits on after the note, and clears it when the model answers', async () => {
    const said: string[] = [];
    const late = scripted([{ content: 'There you are.' }, { finishReason: 'stop' }]);
    const delayed: Streamer<object, object> = async function* slow(request, ctx, metadata, signal): AsyncGenerator<Chunk, Response> {
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      return yield* late.streamer(request, ctx, metadata, signal);
    };
    const out = await collect(guardStream(delayed, { blankRun: 100, stall: () => ({ firstToken: 0, gap: 0, retries: 1, note: 50 }), say: (_ctx, message) => { said.push(message); } }));
    expect(out.map((chunk) => chunk.content ?? '').join('')).toBe('There you are.');
    expect(said[0]).toBe(waitNote('first', 50));
    expect(said[0]).toMatch(/^Waiting for the model to answer \(/);
    expect(said.at(-1)).toBe('');
  });
});
