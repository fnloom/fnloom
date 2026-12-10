/**
 * The model providers the hub AI calls, built from the stored `ProviderRecord`s with their keys revealed from the
 * secret vault: `@aeye/openai` for OpenAI (and OpenAI-compatible base URLs), `@aeye/anthropic` for Anthropic (Claude),
 * `@aeye/google` for Google's Gemini API, `@aeye/openrouter` for OpenRouter, `@aeye/replicate` for Replicate (its
 * picture models, through `@aeye/models`' per-model transformers), `@aeye/aws` for Amazon Bedrock (an access
 * key pair, a Bedrock API key, or the AWS login of the machine the hub runs on), and a local Ollama through `@aeye/ollama` (chat, embeddings and System One decisions;
 * abilities and served windows from its native API). The bootstrap API keys in the model env slice (`OPENAI_API_KEY`,
 * `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) only seed the first records, when none is stored yet;
 * after that the records are the one source.
 * The hub AI is rebuilt whenever a record changes, and whenever a system that brings providers connects or leaves
 * (`reload`); those come from `SystemProviderSource` (`models/remote.ts`).
 */
import type { Provider, Providers } from '@aeye/ai';
import { AnthropicProvider } from '@aeye/anthropic';
import { AWSBedrockProvider } from '@aeye/aws';
import { GoogleProvider } from '@aeye/google';
import { OllamaProvider } from '@aeye/ollama';
import { OpenAIProvider } from '@aeye/openai';
import { replicateTransformers } from '@aeye/models';
import { OpenRouterProvider } from '@aeye/openrouter';
import { ReplicateProvider } from '@aeye/replicate';
import type { Logger } from '@ayepi/log';
import { mintId, type ActorId, type ProviderConfig, type ProviderEdit, type ProviderInput, type ProviderSettings, type SecretId } from '@fnloom/core';
import type { SecretVault } from '../api/index.ts';
import { allRows } from '../store/rows.ts';
import { messageOf } from '../catalog/scope.ts';
import type { HubStore } from '../store/index.ts';

/** The app name OpenRouter shows for the hub's calls. */
const APP_NAME = 'harness';

/**
 * OpenRouter, saying which model answered: each streamed chunk carries the model OpenRouter served (aeye's
 * `Chunk.model`), so a call to a router such as `openrouter/auto` records the model it picked (`LlmInteraction.routedTo`).
 */
export class ServedOpenRouterProvider extends OpenRouterProvider {
  protected override augmentChatChunk(...args: Parameters<OpenRouterProvider['augmentChatChunk']>): void {
    super.augmentChatChunk(...args);
    const [raw, chunk] = args;
    if (typeof raw.model === 'string' && raw.model !== '') chunk.model = raw.model;
  }
}

/**
 * A fetch that gives an error response with no body one that says what failed and where: aeye alone says only
 * `[google] HTTP 404 Not Found with no error message`; this adds the path (`HTTP 404 Not Found at /v1beta/models/…`),
 * which shows which model or endpoint was refused. The JSON is
 * the error shape the Gemini and Anthropic APIs send, so their SDKs read its message as they would theirs. `base` is
 * looked up on each call (`globalThis.fetch` by default).
 */
export function explainedFetch(base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await (base ?? globalThis.fetch)(input, init);
    if (response.ok) return response;
    const text = await response.clone().text().catch(() => '');
    if (text.trim() !== '') return response;
    const url = input instanceof Request ? input.url : String(input);
    const path = URL.canParse(url) ? new URL(url).pathname : url;
    const status = `HTTP ${String(response.status)}${response.statusText === '' ? '' : ` ${response.statusText}`}`;
    const message = `${status} at ${path}`;
    const headers = new Headers(response.headers);
    headers.set('content-type', 'application/json');
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', code: response.status, message, status: response.statusText } }), { status: response.status, statusText: response.statusText, headers });
  };
}

/**
 * A provider record's zero-data-retention arrangement as aeye's provider privacy (`zdr.ts`): OpenAI, Anthropic and
 * Bedrock keep no data only for an account that has one, which the admin says on the record.
 */
function privacyOf(config: { readonly zdrAccount?: boolean | undefined }): { privacy?: { zdrAccount: true } } {
  return config.zdrAccount === true ? { privacy: { zdrAccount: true } } : {};
}

/** Build the aeye provider for one stored config, revealing its keys with `key`. */
export async function buildProvider(config: ProviderConfig, key: (id: SecretId) => Promise<string>, ollamaCap: number): Promise<Provider> {
  switch (config.provider) {
    case 'openai': return new OpenAIProvider({ apiKey: await key(config.apiKey), ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }), ...privacyOf(config) });
    case 'anthropic': return new AnthropicProvider({ apiKey: await key(config.apiKey), fetch: explainedFetch(), ...privacyOf(config) });
    case 'google': return new GoogleProvider({ apiKey: await key(config.apiKey), fetch: explainedFetch() });
    case 'openrouter': return new ServedOpenRouterProvider({ apiKey: await key(config.apiKey), defaultParams: { appName: APP_NAME } });
    // each Replicate model has its own inputs: aeye's transformers (from @aeye/models) say how each is called
    case 'replicate': return new ReplicateProvider({ apiKey: await key(config.apiKey), transformers: replicateTransformers });
    case 'ollama': return new OllamaProvider({
      baseURL: config.baseURL, maxContextWindow: ollamaCap,
      ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }),
      ...(config.decisionModels === undefined ? {} : { decisionModels: config.decisionModels }),
    });
    case 'aws': {
      const { auth } = config;
      // `environment` passes neither, so the AWS SDK finds the hub machine's own login (its default credential chain)
      const credentials = auth.kind === 'environment' ? {}
        : auth.kind === 'apiKey' ? { apiKey: await key(auth.apiKey) }
          : { credentials: { accessKeyId: auth.accessKeyId, secretAccessKey: await key(auth.secretAccessKey), ...(auth.sessionToken === undefined ? {} : { sessionToken: await key(auth.sessionToken) }) } };
      return new AWSBedrockProvider({ region: config.region, ...credentials, ...(config.profilePrefix === undefined ? {} : { modelPrefix: config.profilePrefix }), ...privacyOf(config) });
    }
  }
}

/**
 * A provider as an admin entered it, with each key handed to `seal` (which stores it and gives its id): the config the
 * hub keeps. Every other field (base URL, Ollama's window, Bedrock's region, prefix and sign-in, `zdrAccount`) is kept
 * as typed. Bedrock signing in with the machine's own login (`environment`) has no key.
 */
export async function sealProviderInput(input: ProviderInput, seal: (value: string) => Promise<SecretId>): Promise<ProviderConfig> {
  switch (input.provider) {
    case 'openai': case 'anthropic': case 'google': case 'openrouter': case 'replicate': return { ...input, apiKey: await seal(input.apiKey) };
    case 'ollama': return input;
    case 'aws': {
      const { auth } = input;
      const sealed: Extract<ProviderConfig, { provider: 'aws' }>['auth'] = auth.kind === 'environment' ? auth
        : auth.kind === 'apiKey' ? { kind: 'apiKey', apiKey: await seal(auth.apiKey) }
          : { kind: 'keys', accessKeyId: auth.accessKeyId, secretAccessKey: await seal(auth.secretAccessKey), ...(auth.sessionToken === undefined ? {} : { sessionToken: await seal(auth.sessionToken) }) };
      return { ...input, auth: sealed };
    }
  }
}

/** Why an edit can't be filled from the saved provider: which key it needs typed, in words. */
export class ProviderKeyNeeded extends Error {
  constructor(message: string) { super(message); this.name = 'ProviderKeyNeeded'; }
}

/** Each provider kind's name, as messages say it. */
export const PROVIDER_NAMES: Readonly<Record<ProviderConfig['provider'], string>> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', openrouter: 'OpenRouter', ollama: 'Ollama', aws: 'Amazon Bedrock', replicate: 'Replicate',
};

/**
 * A provider as an admin saved or tested it (`ProviderEdit`), with every key left out filled from the provider saved
 * for that kind (`saved`, revealed with `reveal`): what the hub seals or tests. A key with nothing saved to keep (a new
 * provider, or Bedrock switching how it signs in) is refused with `ProviderKeyNeeded`. Bedrock's session token is kept
 * only along with the secret access key it came with.
 */
export async function fillProviderKeys(edit: ProviderEdit, saved: ProviderConfig | undefined, reveal: (id: SecretId) => Promise<string | undefined>): Promise<ProviderInput> {
  const name = PROVIDER_NAMES[edit.provider];
  const keep = async (typed: string | undefined, id: SecretId | undefined, what: string): Promise<string> => {
    if (typed !== undefined) return typed;
    const value = id === undefined ? undefined : await reveal(id);
    if (value === undefined) throw new ProviderKeyNeeded(`${name} needs its ${what}: there is no saved one to keep.`);
    return value;
  };
  switch (edit.provider) {
    case 'openai': case 'anthropic': case 'google': case 'openrouter': case 'replicate': {
      const stored = saved?.provider === edit.provider ? saved.apiKey : undefined;
      return { ...edit, apiKey: await keep(edit.apiKey, stored, 'API key') };
    }
    case 'ollama': return edit;
    case 'aws': {
      const { auth } = edit;
      const was = saved?.provider === 'aws' ? saved.auth : undefined;
      if (auth.kind === 'environment') return { ...edit, auth };
      if (auth.kind === 'apiKey') return { ...edit, auth: { kind: 'apiKey', apiKey: await keep(auth.apiKey, was?.kind === 'apiKey' ? was.apiKey : undefined, 'Bedrock API key') } };
      const before = was?.kind === 'keys' ? was : undefined;
      const secretAccessKey = await keep(auth.secretAccessKey, before?.secretAccessKey, 'secret access key');
      // a session token belongs with its secret key: kept only when the secret key is kept too
      const token = auth.sessionToken ?? (auth.secretAccessKey === undefined && before?.sessionToken !== undefined ? await keep(undefined, before.sessionToken, 'session token') : undefined);
      return { ...edit, auth: { kind: 'keys', accessKeyId: auth.accessKeyId, secretAccessKey, ...(token === undefined ? {} : { sessionToken: token }) } };
    }
  }
}

/**
 * A saved provider as an admin sees it (`ProviderSettings`): every field as saved, each key as its last four characters
 * (empty when it can't be read). The keys are revealed only to cut them; nothing else of them leaves.
 */
export async function providerSettings(config: ProviderConfig, reveal: (id: SecretId) => Promise<string | undefined>): Promise<ProviderSettings> {
  const last4 = async (id: SecretId): Promise<string> => ((await reveal(id).catch(() => undefined)) ?? '').slice(-4);
  switch (config.provider) {
    case 'openai': case 'anthropic': case 'google': case 'openrouter': case 'replicate': return { ...config, apiKey: await last4(config.apiKey) };
    case 'ollama': return config;
    case 'aws': {
      const { auth } = config;
      const shown: Extract<ProviderSettings, { provider: 'aws' }>['auth'] = auth.kind === 'environment' ? auth
        : auth.kind === 'apiKey' ? { kind: 'apiKey', apiKey: await last4(auth.apiKey) }
          : { kind: 'keys', accessKeyId: auth.accessKeyId, secretAccessKey: await last4(auth.secretAccessKey), ...(auth.sessionToken === undefined ? {} : { sessionToken: await last4(auth.sessionToken) }) };
      return { ...config, auth: shown };
    }
  }
}

/** The providers for one OpenRouter key: OpenRouter alone, or none without a key (tests and live checks). */
export function openRouterProviders(apiKey: string | undefined): Providers {
  return apiKey === undefined ? {} : { openrouter: new ServedOpenRouterProvider({ apiKey, defaultParams: { appName: APP_NAME } }) };
}

/** Where the hub AI's providers come from when they can change while the hub runs. */
export interface ProviderSource {
  /** The providers it has now, by their key on the hub AI. */
  load(): Promise<Providers>;
  /** Hear when `load` would give a different set (the hub AI is rebuilt then). Returns how to stop listening. */
  watch?(changed: () => void): () => void;
}

/** The provider kinds a bootstrap API key alone configures. */
export type SeedKind = 'openai' | 'anthropic' | 'google' | 'openrouter';

/** The bootstrap API keys, by the provider each configures. */
export type SeedKeys = Partial<Record<SeedKind, string>>;

/** The order bootstrap keys are stored in. */
const SEED_ORDER: readonly SeedKind[] = ['openai', 'anthropic', 'google', 'openrouter'];

/** What the stored providers need. */
export interface StoredProvidersDeps {
  readonly store: HubStore;
  readonly secrets: Pick<SecretVault, 'store' | 'reveal'>;
  readonly log: Logger;
  readonly clock: () => number;
  /** The bootstrap API keys, each stored as its provider's record when no provider is stored yet. */
  readonly seed?: { readonly keys: SeedKeys; readonly owner: ActorId } | undefined;
  /** The most window assumed for an Ollama model with no `num_ctx` (`FNLOOM_OLLAMA_DEFAULT_CTX`). */
  readonly ollamaCap: number;
}

/** Providers from the store's provider records. */
export class StoredProviders implements ProviderSource {
  readonly #deps: StoredProvidersDeps;

  constructor(deps: StoredProvidersDeps) {
    this.#deps = deps;
  }

  async load(): Promise<Providers> {
    const { store, secrets, log } = this.#deps;
    await this.#seed();
    const providers: Record<string, Provider> = {};
    const reveal = async (id: SecretId): Promise<string> => {
      const value = await secrets.reveal(id);
      if (value === undefined) throw new Error(`its key (${id}) is missing from the vault`);
      return value;
    };
    for (const record of await allRows(store.table('providers'))) {
      try {
        providers[record.config.provider] = await buildProvider(record.config, reveal, this.#deps.ollamaCap);
      } catch (error) {
        log.warn('provider.unusable', { provider: record.config.provider, record: record.id, error: messageOf(error) });
      }
    }
    log.info('providers.loaded', { providers: Object.keys(providers) });
    return providers;
  }

  /** Store each bootstrap key as its provider's record, once, when no provider is configured. */
  async #seed(): Promise<void> {
    const { store, secrets, clock, log, seed } = this.#deps;
    if (seed === undefined || (await store.table('providers').count()) > 0) return;
    for (const provider of SEED_ORDER) {
      const value = seed.keys[provider];
      if (value === undefined || value === '') continue;
      const apiKey = await secrets.store({ name: `provider:${provider}`, owner: seed.owner, value });
      await store.table('providers').insert({ id: mintId('provider'), config: { provider, apiKey }, createdAt: clock() });
      log.info('provider.seeded', { provider });
    }
  }
}
