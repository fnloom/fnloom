/**
 * The stream guard: every chat stream the hub AI makes (an agent fn's, the chat's, and every call a system forwards
 * through the gateway, its authoring agents' among them) passes through it, so two ways a model wastes a whole answer
 * end as a tool error the model can recover from instead of minutes of tokens or a failed run.
 *
 * - **A degenerate stream:** a tool call's arguments (or the answer's text) run into `FNLOOM_STREAM_BLANK_RUN`
 *   blank characters in a row (spaces, tabs, newlines, or their JSON escapes `\n` `\t` `\r`). GPT-6 Luna once wrote
 *   65k tokens of whitespace into one `set` call of `make_api` over four minutes. The guard stops the provider's
 *   stream there (the call is recorded as ended early) and finishes the call with arguments that say what happened,
 *   which the prompt fails to parse and hands back to the model as that call's error, so it calls again.
 * - **A tool call cut off by the output limit:** the provider finishes with `length` while a call's arguments are
 *   still open. aeye reads `length` as "the context was too big" and forgets history, which never helps a reply that
 *   ran out of room. The guard finishes the open call the same way, saying it hit the output limit, so the model
 *   writes a shorter call.
 *
 * - **A model that goes quiet:** a call that sends nothing at all (no word, no reasoning, no empty keep-alive chunk)
 *   for the first-token wait after it went out, or nothing more for the gap once it started (the admin's model wait
 *   setting, `core/model-wait.ts`). A free model once streamed nothing for over three minutes while the chat said
 *   "Working…". The guard aborts the provider's request (its record closes as failed, timed out) and throws
 *   `ModelStreamTimeout`, a passing failure: the agent tries the step again, at most the setting's tries, and the chat
 *   says so ("The model didn't answer in 2 min: trying again in 2s"). While a call waits on its first chunk (or on the
 *   next one), the guard tells its run what it is waiting on once the note's time has gone by ("Waiting for the model
 *   to answer (20 s)"), and clears that when something arrives. A call waiting for a GPU worker to start
 *   (`models/cold-gpu.ts`, which says so itself) is not timed meanwhile.
 *
 * Text that runs blank just ends there (`stop`). Nothing else in a stream changes.
 */
import { getResponseFromChunks, type Chunk, type Request, type Response, type Streamer, type ToolCall } from '@aeye/core';
import { durationWords } from '@fnloom/core';
import { ModelStreamTimeout } from './failures.ts';

/** How long a quiet call waits on its model, in milliseconds (0: no limit), and how many tries a quiet step gets. */
export interface StallWait {
  /** Nothing at all since the call went out. */
  readonly firstToken: number;
  /** Nothing more since the last chunk. */
  readonly gap: number;
  /** How many more times a step whose call went quiet is tried (`ModelStreamTimeout.retries`). */
  readonly retries: number;
  /** How long before the run is told what the call is waiting on (0: never). */
  readonly note: number;
}

/** What the guard is set with. */
export interface StreamGuardOptions<C = unknown> {
  /** Blank characters in a row that make a stream degenerate (`FNLOOM_STREAM_BLANK_RUN`). */
  readonly blankRun: number;
  /** The waits in force, read as each call starts (none: calls wait as long as their providers keep them open). */
  readonly stall?: (() => StallWait) | undefined;
  /** Whether the call is held up by something that says so itself (a GPU worker starting): its clock starts again. */
  readonly heldUp?: ((context: C) => boolean) | undefined;
  /** Tell the call's run what it is waiting on; `''` clears it. */
  readonly say?: ((context: C, message: string) => void) | undefined;
}

/** How long the guard gives a stopped provider to close its stream (and its records) before it throws anyway. */
export const STOP_GRACE = 2_000;

/** What a run is told while its call waits: "Waiting for the model to answer (20 s)", "The model has gone quiet (40 s)". */
export function waitNote(phase: 'first' | 'gap', waited: number): string {
  const time = durationWords(Math.max(1_000, Math.floor(waited / 1_000) * 1_000));
  return phase === 'first' ? `Waiting for the model to answer (${time})` : `The model has gone quiet (${time})`;
}

/** How much of the arguments a stopped call keeps after its note, so the model sees which call it was. */
export const STOPPED_HEAD = 300;

/** The arguments a stopped call ends with: the note first (what the model reads), then the start of what it wrote. */
export function stoppedArguments(why: 'blank' | 'length', written: string, options: { blankRun: number; maxTokens?: number | undefined }): string {
  const note = why === 'blank'
    ? `Stopped by the hub: these arguments ran into ${options.blankRun} blank characters in a row (a stuck stream), so the call was not run. Call the tool again with the whole arguments as compact JSON, without padding.`
    : `Stopped by the hub: the arguments reached the output limit${options.maxTokens === undefined ? '' : ` (${options.maxTokens} tokens)`} before they were complete, so the call was not run. Call the tool again with shorter arguments (a smaller draft, fewer rows, no padding).`;
  const head = written.trimEnd().slice(0, STOPPED_HEAD);
  return head === '' ? note : `${note}\nIt began: ${head}`;
}

/** Counts the blank characters at the end of a growing text, a piece at a time. */
export class BlankRun {
  #scanned = 0;
  #run = 0;
  #escape = false;

  /** The run after reading `text`'s new part (`text` is the whole text so far, or `delta` only the new part). */
  read(text: string, delta = false): number {
    const from = delta ? 0 : this.#scanned;
    if (!delta && text.length < this.#scanned) { this.#scanned = 0; this.#run = 0; this.#escape = false; return this.read(text); }
    for (let i = from; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (this.#escape) {
        this.#escape = false;
        // `\n` `\t` `\r` inside a JSON string: blank, counted as one
        if (c === 110 || c === 116 || c === 114) { this.#run += 1; continue; }
        this.#run = 0;
        continue;
      }
      if (c === 92) { this.#escape = true; continue; }
      if (c === 32 || c === 9 || c === 10 || c === 13) { this.#run += 1; continue; }
      this.#run = 0;
    }
    if (!delta) this.#scanned = text.length;
    return this.#run;
  }

  get run(): number {
    return this.#run;
  }
}

/** The calls a chunk names or grows. */
function callsOf(chunk: Chunk): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const call of [chunk.toolCallNamed, chunk.toolCallArguments]) {
    if (call !== undefined && !calls.some((c) => c.id === call.id)) calls.push(call);
  }
  return calls;
}

/** A chunk without what it says about the calls in `drop` (calls the guard already finished). */
function without(chunk: Chunk, drop: ReadonlySet<string>): Chunk | undefined {
  if (drop.size === 0) return chunk;
  const { toolCallNamed, toolCallArguments, toolCall, ...rest } = chunk;
  const kept: Chunk = { ...rest };
  if (toolCallNamed !== undefined && !drop.has(toolCallNamed.id)) kept.toolCallNamed = toolCallNamed;
  if (toolCallArguments !== undefined && !drop.has(toolCallArguments.id)) kept.toolCallArguments = toolCallArguments;
  if (toolCall !== undefined && !drop.has(toolCall.id)) kept.toolCall = toolCall;
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * The next chunk of `iterator`, waiting at most `limit` ms (0: as long as it takes) of the call's clock, which
 * starts again while `heldUp` says so; past it, `stop` is called with the stall (it aborts the provider) and the
 * stall is thrown once the provider has closed its stream, or after `STOP_GRACE`. Every `note` ms the run is told
 * what the call waits on (`told` says it was).
 */
async function nextWithin<T>(
  iterator: AsyncIterator<Chunk, T>, phase: 'first' | 'gap', wait: StallWait, hooks: { heldUp: () => boolean; say: (message: string) => void; stop: (stall: ModelStreamTimeout) => void; told: { said: boolean } },
): Promise<IteratorResult<Chunk, T>> {
  const pending = iterator.next();
  const limit = phase === 'first' ? wait.firstToken : wait.gap;
  if (limit <= 0 && wait.note <= 0) return pending;
  return new Promise<IteratorResult<Chunk, T>>((resolve, reject) => {
    let since = Date.now();
    let settled = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const done = (): void => { settled = true; for (const timer of timers) clearTimeout(timer); };
    const check = (): void => {
      if (settled || limit <= 0) return;
      const now = Date.now();
      // held up by something that says so itself: the call's clock starts again
      if (hooks.heldUp()) since = now;
      const left = since + limit - now;
      if (left > 0) { timers.push(setTimeout(check, left)); return; }
      done();
      const stall = new ModelStreamTimeout(phase, limit, wait.retries);
      hooks.stop(stall);
      // the provider closes its stream (and the call's records) on the abort; one that ignores it is not waited on
      void Promise.race([pending.then(() => undefined, () => undefined), new Promise((r) => { setTimeout(r, STOP_GRACE).unref(); })]).then(() => { reject(stall); });
    };
    const note = (): void => {
      if (settled) return;
      if (!hooks.heldUp()) { hooks.told.said = true; hooks.say(waitNote(phase, Date.now() - since)); }
      timers.push(setTimeout(note, Math.max(wait.note, 5_000)));
    };
    if (limit > 0) timers.push(setTimeout(check, limit));
    if (wait.note > 0) timers.push(setTimeout(note, wait.note));
    pending.then((item) => { if (settled) return; done(); resolve(item); }, (error: unknown) => {
      if (settled) return;
      done();
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the provider's own error, passed on as it is
      reject(error);
    });
  });
}

/** Wrap a streamer in the guard. */
export function guardStream<C, M>(inner: Streamer<C, M>, options: StreamGuardOptions<C>): Streamer<C, M> {
  return async function* guarded(request: Request, context, metadata, signal): AsyncGenerator<Chunk, Response> {
    const out: Chunk[] = [];
    const emit = (chunk: Chunk): Chunk => { out.push(chunk); return chunk; };
    const runs = new Map<string, BlankRun>();
    /** Calls still open: named, not finished by the provider. */
    const open = new Map<string, ToolCall>();
    /** Calls the guard finished; what the provider says of them later is dropped. */
    const ended = new Set<string>();
    const text = new BlankRun();
    // the provider's request is aborted by the caller's signal, or by the guard when the model goes quiet
    const controller = new AbortController();
    const follow = (): void => { controller.abort(signal?.reason); };
    if (signal?.aborted === true) follow(); else signal?.addEventListener('abort', follow, { once: true });
    const wait = options.stall?.();
    const told = { said: false };
    const hooks = {
      heldUp: () => options.heldUp?.(context) ?? false,
      say: (message: string) => { options.say?.(context, message); },
      stop: (stall: ModelStreamTimeout) => { controller.abort(stall); },
      told,
    };
    const iterator = inner(request, context, metadata, controller.signal);
    let finished = false;
    let first = true;
    try {
      for (;;) {
        const item = wait === undefined ? await iterator.next() : await nextWithin(iterator, first ? 'first' : 'gap', wait, hooks);
        if (item.done === true) { finished = true; break; }
        first = false;
        // something arrived: what the run was told it waits on is over
        if (told.said) { told.said = false; hooks.say(''); }
        const chunk = item.value;
        for (const call of callsOf(chunk)) {
          if (ended.has(call.id)) continue;
          open.set(call.id, call);
          const run = runs.get(call.id) ?? new BlankRun();
          runs.set(call.id, run);
          if (run.read(call.arguments) >= options.blankRun) {
            // stop the provider here (returning its stream): the call ends early and is recorded so
            const stopped: ToolCall = { id: call.id, name: call.name, arguments: stoppedArguments('blank', call.arguments, options) };
            // only the finished call goes out (a growing one would be sent on as a delta of what it replaced)
            yield emit({ ...(chunk.toolCallNamed?.id === call.id ? { toolCallNamed: stopped } : {}), toolCall: stopped, finishReason: 'tool_calls' });
            return getResponseFromChunks(out);
          }
        }
        if (chunk.toolCall !== undefined) open.delete(chunk.toolCall.id);
        if (chunk.content !== undefined && chunk.content !== '' && text.read(chunk.content, true) >= options.blankRun) {
          const { content, ...rest } = chunk;
          const head = content.trimEnd();
          yield emit({ ...rest, ...(head === '' ? {} : { content: head }), finishReason: 'stop' });
          return getResponseFromChunks(out);
        }
        if (chunk.finishReason === 'length' && open.size > 0) {
          const kept = without({ ...chunk, finishReason: 'tool_calls' }, ended);
          if (kept !== undefined) yield emit(kept);
          for (const call of open.values()) {
            ended.add(call.id);
            const stopped: ToolCall = { id: call.id, name: call.name, arguments: stoppedArguments('length', call.arguments, { blankRun: options.blankRun, maxTokens: request.maxTokens }) };
            yield emit({ toolCall: stopped });
          }
          open.clear();
          continue;
        }
        const kept = without(chunk, ended);
        if (kept !== undefined) yield emit(kept);
      }
      return getResponseFromChunks(out);
    } finally {
      signal?.removeEventListener('abort', follow);
      // left early (a stop above, the caller's return, a throw): the provider's stream is returned, as `for await` did;
      // after a stall it was aborted and may never answer, so it is not waited on
      if (!finished) {
        const closing = iterator.return(getResponseFromChunks(out));
        if (controller.signal.reason instanceof ModelStreamTimeout) void closing.catch(() => undefined);
        else await closing.catch(() => undefined);
      }
    }
  };
}
