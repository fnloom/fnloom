/**
 * Models served by GPU pools that scale (an admin lists them under Admin › Workers): when a call finds no model server
 * answering yet (a pool scaling up past its warm pods, a pod being replaced), it **waits and says so** ("Starting a GPU
 * worker, usually 2–5 minutes") on the run, trying again every few seconds, up to the admin's limit (default 5
 * minutes). Past the limit the model is marked cold and **the call itself goes to the fallback model** the admin set,
 * when the hub's model-call checks (the model policy among them) allow that model for it; it is priced as the fallback
 * (its cost reported with its usage). With no fallback, or one not allowed, the call fails saying so. While the model
 * is cold, new calls someone waits on go straight to the fallback (picked before the hub's checks run). Background work
 * (the hub's own, no run) just waits. The first call a model server answers marks it warm again.
 */
import type { AIContextAny, AIMetadataAny, ModelInfo, Provider } from '@aeye/ai';
import type { Chunk, Executor, Response, Streamer, Usage } from '@aeye/core';
import type { Logger } from '@ayepi/log';
import { RemoteProviderError } from './remote.ts';

/** How long a call someone waits on waits for a GPU worker before the admin's limit (5 minutes). */
export const COLD_GPU_WAIT = 300_000;

/** What a person waiting on a call to a cold GPU model is told. */
export const COLD_GPU_MESSAGE = 'Starting a GPU worker, usually 2–5 minutes';

/** The admin's GPU setting: which models GPU pools serve, how long a call waits for one, and the fallback model. */
export interface GpuSetting {
  /** `provider/model` (or a bare model id) of the models served by GPU pools. */
  readonly models: readonly string[];
  /** How long a call someone waits on waits for a GPU worker, in milliseconds. */
  readonly waitMs: number;
  /** The model calls go to while one is cold (`provider/model`), if the admin set one. */
  readonly fallback?: string | undefined;
}

/** What the tracker needs. */
export interface ColdGpuOptions {
  readonly setting: () => GpuSetting | undefined;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  readonly clock?: () => number;
  /** Tell a run what its call is waiting for. */
  readonly say?: (run: string, message: string) => void;
  /** How long between tries while waiting (default 10 s). */
  readonly every?: number;
}

/** The fallback a call that waited too long goes to: its provider and model, and how its usage is priced. */
export interface ColdFallback {
  readonly provider: Provider;
  readonly model: ModelInfo;
  readonly price: (usage: Usage) => number;
}

/** The call a wrapped provider serves: its run (absent: the hub's own work, which waits as long as it takes). */
export interface ColdCall {
  readonly run?: string | undefined;
  readonly aborted: () => boolean;
  /** The fallback for this call past the limit: undefined when none is set, or why the hub's checks refused it. */
  readonly fallback?: (() => Promise<ColdFallback | { readonly refused: string } | undefined>) | undefined;
}

/** The limit passed with no GPU worker answering. */
class WaitedTooLong extends Error {
  override readonly name = 'WaitedTooLong';
}

/** Tracks which GPU-pool models are cold, and makes their calls wait. */
export class ColdGpuModels {
  readonly #o: ColdGpuOptions;
  /** Models found cold (no server answered within the limit), by key, since when. */
  readonly #cold = new Map<string, number>();
  /** Runs whose call waits for a GPU worker now, until when (their next try): the stream guard doesn't time them meanwhile. */
  readonly #waiting = new Map<string, number>();

  constructor(options: ColdGpuOptions) {
    this.#o = options;
  }

  /** Whether a model is one a GPU pool serves. */
  isGpu(provider: string, model: string): boolean {
    const models = this.#o.setting()?.models ?? [];
    return models.includes(`${provider}/${model}`) || models.includes(model);
  }

  /** The fallback model (`provider/model`) to use instead of a cold one, when the admin set one. */
  fallbackFor(provider: string, model: string): string | undefined {
    if (!this.#cold.has(`${provider}/${model}`)) return undefined;
    const fallback = this.#o.setting()?.fallback;
    return fallback === undefined || fallback === `${provider}/${model}` ? undefined : fallback;
  }

  /** The admin's fallback model (`provider/model`), cold or not: what a call that waited too long goes to. */
  fallbackModel(provider: string, model: string): string | undefined {
    const fallback = this.#o.setting()?.fallback;
    return fallback === undefined || fallback === `${provider}/${model}` ? undefined : fallback;
  }

  /** Whether a run's model call is waiting for a GPU worker to start now (it says so itself, so it isn't timed as quiet). */
  waiting(run: string): boolean {
    const until = this.#waiting.get(run);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.#waiting.delete(run);
    return false;
  }

  /** Whether a model is cold now. */
  cold(provider: string, model: string): boolean {
    return this.#cold.has(`${provider}/${model}`);
  }

  /** A provider whose calls wait for a GPU worker to answer, saying so, up to the limit (forever for background work). */
  wrap(provider: Provider, key: { readonly provider: string; readonly model: string }, call: ColdCall): Provider {
    const name = `${key.provider}/${key.model}`;
    const clock = this.#o.clock ?? Date.now;
    const every = this.#o.every ?? 10_000;
    /** Wait for the next try, or throw once the limit is past. */
    const waitOrGiveUp = async (started: number, error: unknown, told: { said: boolean }): Promise<void> => {
      const limit = this.#o.setting()?.waitMs ?? COLD_GPU_WAIT;
      const background = call.run === undefined;
      if (!unavailable(error) || call.aborted()) throw error;
      if (!background && clock() - started >= limit) {
        if (!this.#cold.has(name)) this.#cold.set(name, clock());
        this.#o.log.warn('models.gpu.cold', { model: name, waited: clock() - started });
        throw new WaitedTooLong(`No GPU worker for ${name} started within ${Math.round(limit / 60_000)} minutes.`);
      }
      if (!told.said && call.run !== undefined) { told.said = true; this.#o.say?.(call.run, COLD_GPU_MESSAGE); }
      if (!told.said && background) { told.said = true; this.#o.log.info('models.gpu.waiting', { model: name }); }
      // the wall clock, as the stream guard's: held until a little past the next try
      if (call.run !== undefined) this.#waiting.set(call.run, Date.now() + every + 5_000);
      await new Promise((resolve) => setTimeout(resolve, every));
    };
    /** Past the limit: the fallback this call may use, or the error saying why there is none. */
    const fallbackOr = async (waited: WaitedTooLong): Promise<ColdFallback> => {
      const found = await call.fallback?.();
      if (found === undefined) throw new RemoteProviderError(waited.message, 'provider');
      if ('refused' in found) throw new RemoteProviderError(`${waited.message} The fallback model can't be used for it: ${found.refused}`, 'provider');
      this.#o.log.info('models.gpu.fallback', { from: name, to: `${found.model.provider}/${found.model.id}`, run: call.run });
      return found;
    };
    /** A response priced as the fallback that gave it. */
    const priced = (response: Response, fallback: ColdFallback): Response => (response.usage === undefined ? response : { ...response, usage: { ...response.usage, cost: fallback.price(response.usage) } });
    const warm = (): void => {
      if (this.#cold.delete(name)) this.#o.log.info('models.gpu.warm', { model: name });
    };
    const executor = provider.createExecutor === undefined ? undefined : (config: unknown): Executor<AIContextAny, AIMetadataAny> => async (request, context, metadata, signal) => {
      const run = provider.createExecutor?.(config);
      if (run === undefined) throw new RemoteProviderError(`${name} can't answer`, 'provider');
      const started = clock();
      const told = { said: false };
      for (;;) {
        try {
          const answer = await run(request, context, metadata, signal);
          warm();
          return answer;
        } catch (error) {
          try {
            await waitOrGiveUp(started, error, told);
          } catch (stop) {
            if (!(stop instanceof WaitedTooLong)) throw stop;
            const fallback = await fallbackOr(stop);
            const other = fallback.provider.createExecutor?.(fallback.provider.config);
            if (other === undefined) throw new RemoteProviderError(stop.message, 'provider');
            return priced(await other(request, context, { ...metadata, model: fallback.model }, signal), fallback);
          }
        }
      }
    };
    const streamer = provider.createStreamer === undefined ? undefined : (config: unknown): Streamer<AIContextAny, AIMetadataAny> => async function* stream(request, context, metadata, signal): AsyncGenerator<Chunk, Response> {
      const started = clock();
      const told = { said: false };
      for (;;) {
        const make = provider.createStreamer?.(config);
        if (make === undefined) throw new RemoteProviderError(`${name} can't stream`, 'provider');
        const chunks = make(request, context, metadata, signal);
        let answered = false;
        try {
          let item = await chunks.next();
          while (item.done !== true) {
            answered = true;
            yield item.value;
            item = await chunks.next();
          }
          warm();
          return item.value;
        } catch (error) {
          // part of the answer already went out: it fails as it would have
          if (answered) throw error;
          try {
            await waitOrGiveUp(started, error, told);
          } catch (stop) {
            if (!(stop instanceof WaitedTooLong)) throw stop;
            const fallback = await fallbackOr(stop);
            const other = fallback.provider.createStreamer?.(fallback.provider.config);
            if (other === undefined) throw new RemoteProviderError(stop.message, 'provider');
            const response = yield* other(request, context, { ...metadata, model: fallback.model }, signal);
            return priced(response, fallback);
          }
        }
      }
    };
    const wrapped: Provider = {
      ...provider,
      ...(executor === undefined ? {} : { createExecutor: executor }),
      ...(streamer === undefined ? {} : { createStreamer: streamer }),
    };
    return wrapped;
  }
}

/**
 * Whether an error means no model server answered yet: the connection was refused, reset or unreachable, a proxy in
 * front said 502, 503 or 504, or the server is still loading. Anything else (a refused key, a limit, the request's own
 * fault) is the call's answer, and fails it at once, background work too.
 */
export function unavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // a system's provider said what kind of failure it was: only its plain provider failures can be a cold server
  if (error instanceof RemoteProviderError && error.kind !== 'provider') return false;
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  if (status !== undefined) return status === 502 || status === 503 || status === 504;
  const text = `${error.message} ${'code' in error ? String(error.code) : ''}`;
  if (/\b(401|403|429)\b|unauthori[sz]ed|forbidden|invalid api key|rate limit|quota/i.test(text)) return false;
  return /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ETIMEDOUT|socket hang up|fetch failed|\b50[234]\b|bad gateway|service unavailable|gateway time-?out|not connected|is not set up|loading/i.test(text);
}
