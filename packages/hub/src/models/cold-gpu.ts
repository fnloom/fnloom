/**
 * Models served by GPU pools that scale (an admin lists them under Admin › Workers): when a call finds no model server
 * answering yet (a pool scaling up past its warm pods, a pod being replaced), it **waits and says so** ("Starting a GPU
 * worker, usually 2–5 minutes") on the run, trying again every few seconds, up to the admin's limit (default 5
 * minutes). Past the limit the call fails and the model is marked cold: while it is, calls a person is waiting on go to
 * the **fallback model** the admin set, if any (picked before the hub's checks run, so the model policy still decides
 * whether it may be used, and the call is priced as that model). Background work (the hub's own, no run) just waits.
 * The first call a model server answers marks it warm again.
 */
import type { AIContextAny, AIMetadataAny, Provider } from '@aeye/ai';
import type { Chunk, Executor, Response, Streamer } from '@aeye/core';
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

/** The call a wrapped provider serves: its run (absent: the hub's own work, which waits as long as it takes). */
export interface ColdCall {
  readonly run?: string | undefined;
  readonly aborted: () => boolean;
}

/** Tracks which GPU-pool models are cold, and makes their calls wait. */
export class ColdGpuModels {
  readonly #o: ColdGpuOptions;
  /** Models found cold (no server answered within the limit), by key, since when. */
  readonly #cold = new Map<string, number>();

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
        throw new RemoteProviderError(`No GPU worker for ${name} started within ${Math.round(limit / 60_000)} minutes.`, 'provider');
      }
      if (!told.said && call.run !== undefined) { told.said = true; this.#o.say?.(call.run, COLD_GPU_MESSAGE); }
      if (!told.said && background) { told.said = true; this.#o.log.info('models.gpu.waiting', { model: name }); }
      await new Promise((resolve) => setTimeout(resolve, every));
    };
    const warm = (): void => {
      if (this.#cold.delete(name)) this.#o.log.info('models.gpu.warm', { model: name });
    };
    const executor = provider.createExecutor === undefined ? undefined : (config: unknown): Executor<AIContextAny, AIMetadataAny> => async (...args) => {
      const run = provider.createExecutor?.(config);
      if (run === undefined) throw new RemoteProviderError(`${name} can't answer`, 'provider');
      const started = clock();
      const told = { said: false };
      for (;;) {
        try {
          const answer = await run(...args);
          warm();
          return answer;
        } catch (error) {
          await waitOrGiveUp(started, error, told);
        }
      }
    };
    const streamer = provider.createStreamer === undefined ? undefined : (config: unknown): Streamer<AIContextAny, AIMetadataAny> => async function* stream(...args): AsyncGenerator<Chunk, Response> {
      const started = clock();
      const told = { said: false };
      for (;;) {
        const make = provider.createStreamer?.(config);
        if (make === undefined) throw new RemoteProviderError(`${name} can't stream`, 'provider');
        const chunks = make(...args);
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
          await waitOrGiveUp(started, error, told);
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

/** Whether an error means no model server answered (rather than the request's own fault). */
function unavailable(error: unknown): boolean {
  if (error instanceof RemoteProviderError) return error.kind !== 'model';
  if (!(error instanceof Error)) return false;
  return /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|socket hang up|fetch failed|\b50[234]\b|not connected|is not set up|loading/i.test(`${error.message} ${'code' in error ? String(error.code) : ''}`);
}
