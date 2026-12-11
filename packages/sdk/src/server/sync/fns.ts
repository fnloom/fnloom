/**
 * The sync fns' implementations over a `SyncEngine`, for a system whose sync needs nothing of its own around them: a
 * client for the person's connection (`open`) and how the service's problems read (`problem`). A system spreads the
 * result into its `fns` and adds `syncKind` (its `kinds.sync`) and `syncLifecycle`.
 */
import type { Json, PreviewAnswer, RunConnection } from '@fnloom/core';
import type { SyncStatusValue } from '../../sync/shapes.ts';
import { SyncRefused, type SaveSyncFn, type SyncEngine, type SyncKindCtx, type SyncOnArgs, type SyncRun } from './engine.ts';

/** A failure as a fn reports it. */
export interface SyncFailure {
  readonly class: 'caller' | 'retry' | 'fatal';
  readonly message: string;
  readonly code: string;
}

/** What a sync fn's run gives the implementations (any fn ctx has it). */
interface RunCtx<R, Cfg> {
  readonly connection: RunConnection | undefined;
  readonly store: unknown;
  readonly config: Cfg;
  readonly run: SyncRun['run'];
  done(result: SyncStatusValue): R;
  fail(kind: 'caller' | 'retry' | 'fatal', message: string, extra?: { code?: string }): R;
}

/** What a sync fn's preview gives them. */
interface PreviewCtxLike<Cfg> {
  readonly connection?: RunConnection | undefined;
  readonly store: unknown;
  readonly config: Cfg;
  readonly user: SyncRun['run']['user'];
}

/** The scope args the sync fns take. */
interface ScopeArgs {
  readonly scopes?: readonly string[] | undefined;
}

/** How a system opens its service for a sync fn. */
export interface SyncFnsOptions<C, Cfg> {
  /**
   * The service as the person's connection reaches it (a token, a refresh hook). `timeZone` is the person's (IANA), for
   * a service that gives times in a zone it is asked for; absent when unknown.
   */
  open(input: { readonly connection: RunConnection; readonly config: Cfg; readonly caller: SyncRun['run']['user']['id']; readonly timeZone?: string | undefined; readonly preview: boolean }): C;
  /** How a thrown error reads as a fn failure; undefined: not the service's (thrown on). */
  problem(error: unknown): SyncFailure | undefined;
  /** What a person with no connection is told. */
  readonly notConnected: string;
}

/** The sync fns' implementations, for a system's `fns`. */
export function syncFnImpls<C, Cfg>(engine: SyncEngine<C>, options: SyncFnsOptions<C, Cfg>) {
  /** Run a sync fn: its refusals and the service's problems as failures. */
  async function guarded<R>(ctx: RunCtx<R, Cfg>, work: (run: SyncRun) => Promise<SyncStatusValue>): Promise<R> {
    if (ctx.connection === undefined) { return ctx.fail('caller', options.notConnected, { code: 'not-connected' }); }
    try {
      return ctx.done(await work({ connection: ctx.connection, store: ctx.store, run: ctx.run }));
    } catch (error) {
      if (error instanceof SyncRefused) { return ctx.fail('caller', error.message, { code: error.code }); }
      const failure = options.problem(error);
      if (failure === undefined) { throw error; }
      return ctx.fail(failure.class, failure.message, { code: failure.code });
    }
  }
  /** A sync fn's preview: its card, or refused with why. */
  async function previewing(ctx: PreviewCtxLike<Cfg>, card: (run: SyncRun) => Promise<{ title: string; text: string }>, irreversible: boolean): Promise<PreviewAnswer> {
    if (ctx.connection === undefined) { return { refused: options.notConnected }; }
    try {
      const made = await card({ connection: ctx.connection, store: ctx.store, run: { user: ctx.user } });
      return { preview: { title: made.title, parts: [{ type: 'text', text: made.text }], irreversible } };
    } catch (error) {
      if (error instanceof SyncRefused) { return { refused: error.message }; }
      const failure = options.problem(error);
      if (failure === undefined) { throw error; }
      return { refused: failure.message };
    }
  }
  const client = (ctx: { readonly connection?: RunConnection | undefined; readonly config: Cfg }, user: SyncRun['run']['user'], preview: boolean): C => {
    if (ctx.connection === undefined) { throw new SyncRefused('not-connected', options.notConnected); }
    return options.open({ connection: ctx.connection, config: ctx.config, caller: user.id, ...(user.timeZone === undefined ? {} : { timeZone: user.timeZone }), preview });
  };
  return {
    sync_status: { run: <R>(_args: unknown, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.status(run)) },
    sync_on: {
      run: <R>(args: SyncOnArgs, ctx: RunCtx<R, Cfg> & { readonly fns: { readonly saveFn: (input: Parameters<SaveSyncFn>[0]) => PromiseLike<unknown> } }) =>
        guarded(ctx, (run) => engine.on(run, client(ctx, ctx.run.user, false), args, async (input) => { await ctx.fns.saveFn(input); })),
      preview: (args: SyncOnArgs, ctx: PreviewCtxLike<Cfg>) => previewing(ctx, (run) => engine.onCard(run, client(ctx, ctx.user, true), args), false),
    },
    sync_pause: { run: <R>(args: ScopeArgs, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.change(run, args.scopes, 'pause')) },
    sync_resume: { run: <R>(args: ScopeArgs, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.change(run, args.scopes, 'resume')) },
    sync_off: { run: <R>(args: ScopeArgs, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.change(run, args.scopes, 'off')) },
    sync_start_over: { run: <R>(args: ScopeArgs, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.change(run, args.scopes, 'start-over')) },
    sync_now: { run: <R>(args: ScopeArgs & { readonly due?: boolean | undefined }, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.now(run, client(ctx, ctx.run.user, false), { scopes: args.scopes, due: args.due, config: ctx.config })) },
    sync_delete_records: {
      run: <R>(args: ScopeArgs, ctx: RunCtx<R, Cfg>) => guarded(ctx, (run) => engine.deleteRecords(run, args.scopes)),
      preview: (args: ScopeArgs, ctx: PreviewCtxLike<Cfg>) => previewing(ctx, (run) => engine.deleteCard(run, args.scopes), true),
    },
  };
}

/** The `sync` kind's implementation, for a system's `kinds.sync`. */
export function syncKindImpl<C>(engine: SyncEngine<C>) {
  return {
    check: (): Promise<string[]> => Promise.resolve([]),
    describe: () => engine.describeKind(),
    run: <R>(_payload: unknown, _args: Json, ctx: SyncKindCtx<R>) => engine.runKind(ctx),
  };
}

/** The lifecycle hooks the engine needs: its timer, and the context it writes records through. */
export function syncLifecycle<C>(engine: SyncEngine<C>) {
  return {
    started: (ctx: unknown): Promise<void> => { engine.start(ctx); return Promise.resolve(); },
    stopping: (): Promise<void> => engine.stop(),
  };
}
