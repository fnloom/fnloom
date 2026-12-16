/**
 * People's ChatGPT plans (`core/chatgpt-plan.ts`): signing in, keeping each person's sign-in fresh in the vault, and the
 * one provider (`hub/chatgpt`) whose every call goes on the plan of the person it is for.
 *
 * Signing in ends at `http://127.0.0.1:<port>/auth/callback`, the only kind of address OpenAI sends a browser back to.
 * The hub listens there while a sign-in waits, which hears a browser on its own machine; a person on another one pastes
 * the address their browser was sent to (`finish`). Pending sign-ins are in memory: after a restart, start again.
 */
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { reject } from '@ayepi/core';
import { z } from 'zod';
import type { Logger } from '@ayepi/log';
import type { AIContextAny, ModelInfo, Providers } from '@aeye/ai';
import { openaiModels } from '@aeye/models';
import {
  ChatGPTAuthError, type ChatGPTConfig, type ChatGPTCredentials, type ChatGPTPlan, ChatGPTProvider, ChatGPTSession, type ChatGPTSignIn, createChatGPTHostId, finishChatGPTSignIn, hasPlanUsage,
  startChatGPTSignIn,
} from '@aeye/openai';
import { ActorId, CHATGPT_HOST_OPTION, CHATGPT_PROVIDER, compact, type ChatGPTPlanRecord, type ChatGPTPlanView, type ChatGPTSignInStart, type ChatGPTSignInStatus } from '@fnloom/core';
import type { SecretVault } from '../api/index.ts';
import { messageOf } from '../catalog/scope.ts';
import type { ProviderSource } from '../execution/providers.ts';
import { allRows } from '../store/rows.ts';
import type { HubStore } from '../store/index.ts';

/** The app's name on ChatGPT's permission page. */
const APP_NAME = 'fnloom';

/** How long a sign-in waits for the person. */
const SIGN_IN_WINDOW = 10 * 60_000;

/** How old a plan's model list gets before it is read again. */
const MODELS_AGE = 24 * 60 * 60_000;

/** What a pasted address that isn't this sign-in's is told; the right one still works. */
const WRONG_ADDRESS = 'That isn\'t the address this sign-in ended on. On the page that couldn\'t load, copy the whole address, starting with http://127.0.0.1.';

/** Below every other provider: a model named without its provider is never a plan's while anyone else serves it. */
const LAST_PRIORITY = 1_000;

/** What the plans use. */
export interface ChatGPTPlansDeps {
  readonly store: HubStore;
  readonly secrets: SecretVault;
  readonly log: Logger;
  readonly clock: () => number;
  /** Whether this hub may offer plans. */
  readonly offered: () => boolean;
  /** Instead of the global fetch, for tests. */
  readonly fetch?: typeof fetch;
}

/** A sign-in waiting for its callback. */
interface Pending {
  readonly actor: ActorId;
  readonly signIn: ChatGPTSignIn;
  readonly server: Server | undefined;
  readonly timer: ReturnType<typeof setTimeout>;
  state: ChatGPTSignInStatus;
  /** The callback being finished: heard and pasted at once, it is used only once. */
  finishing?: Promise<ChatGPTSignInStatus> | undefined;
}

/** Who a call is for, as the hub puts it on the aeye context (`HubCallContext`). */
const CallFor = z.object({ call: z.object({ actor: ActorId }).optional(), actor: ActorId.optional() });

/** A kept sign-in. */
const Credentials = z.object({
  clientId: z.string(), subject: z.string(), email: z.string().optional(), name: z.string().optional(), accessToken: z.string().optional(), refreshToken: z.string().optional(),
  expiresAt: z.number(), scopes: z.array(z.string()),
});
// what aeye gives to keep is what is read back: a change there fails to compile here
true satisfies ChatGPTCredentials extends z.infer<typeof Credentials> ? true : false;

/** People's ChatGPT plans, and the provider that spends them. */
export class ChatGPTPlans implements ProviderSource {
  readonly #deps: ChatGPTPlansDeps;
  readonly #sessions = new Map<ActorId, Promise<ChatGPTSession>>();
  readonly #pending = new Map<string, Pending>();
  readonly #watchers = new Set<() => void>();

  constructor(deps: ChatGPTPlansDeps) {
    this.#deps = deps;
  }

  // ─── The provider ───────────────────────────────────────────────────────────

  /** The plans' provider, once anyone has had a plan: a chat still set to one is then told why it can't be used. */
  async load(): Promise<Providers> {
    if (await this.#deps.store.table('chatgptPlans').count() === 0) return {};
    return { [CHATGPT_PROVIDER]: this.#provider() };
  }

  watch(changed: () => void): () => void {
    this.#watchers.add(changed);
    return () => { this.#watchers.delete(changed); };
  }

  /** The ids of the models a person's plan has, none without one. */
  async modelsOf(actor: ActorId): Promise<ReadonlySet<string>> {
    const row = await this.#row(actor);
    return new Set(row?.status === 'connected' && this.#deps.offered() ? row.models.map((model) => model.id) : []);
  }

  #provider(): PlansProvider {
    return new PlansProvider({
      models: openaiModels,
      session: (ctx) => this.#planOf(ctx),
      ...(this.#deps.fetch === undefined ? {} : { fetch: this.#deps.fetch }),
    }, async () => (await allRows(this.#deps.store.table('chatgptPlans'))).flatMap((row) => row.models));
  }

  /** The plan a call goes on: its person's, read when the call asks for a token. */
  #planOf(ctx: AIContextAny): ChatGPTPlan {
    const { call, actor } = CallFor.parse(ctx);
    const who = call?.actor ?? actor;
    const own = async <T>(use: (session: ChatGPTSession) => Promise<T>): Promise<T> => {
      if (who === undefined) throw new ChatGPTAuthError('no_person', 'A ChatGPT plan is one person\'s, and this call is for no one');
      const row = this.#deps.offered() ? await this.#row(who) : undefined;
      if (row?.status !== 'connected') {
        throw new ChatGPTAuthError('not_connected', row?.problem ?? 'This model is on a ChatGPT plan, and yours isn\'t connected: connect it in Settings › Account, or pick another model', { signInNeeded: true });
      }
      try {
        return await use(await this.#session(row));
      } catch (error) {
        if (error instanceof ChatGPTAuthError && error.signInNeeded) await this.#expire(who, error);
        throw error;
      }
    };
    return { token: () => own((session) => session.token()), renew: () => own((session) => session.renew()) };
  }

  // ─── A person's plan ────────────────────────────────────────────────────────

  /** A person's plan for their settings; a list of models a day old is read again behind it. */
  async view(actor: ActorId): Promise<ChatGPTPlanView> {
    const row = await this.#row(actor);
    if (row?.status === 'connected' && this.#deps.offered() && this.#deps.clock() - row.modelsAt > MODELS_AGE) {
      void this.#readModels(row).catch((error: unknown) => { this.#deps.log.warn('chatgpt.models-failed', { actor, error: messageOf(error) }); });
    }
    const waiting = [...this.#pending].find(([, pending]) => pending.actor === actor && pending.state.status === 'waiting');
    return {
      ...(waiting === undefined ? {} : { waiting: { id: waiting[0], url: waiting[1].signIn.url } }),
      offered: this.#deps.offered(), status: row?.status ?? 'disconnected', models: row?.status === 'connected' ? row.models.map((model) => model.name) : [],
      ...(row?.email === undefined ? {} : { email: row.email }), ...(row?.problem === undefined ? {} : { problem: row.problem }),
    };
  }

  /**
   * Begin a sign-in. `other`: to another account than last time. Starting again gives up on the person's earlier one.
   */
  async start(actor: ActorId, other = false): Promise<ChatGPTSignInStart> {
    if (!this.#deps.offered()) throw reject(403, 'NOT_OFFERED', 'This hub doesn\'t offer ChatGPT plans');
    for (const [id, pending] of this.#pending) if (pending.actor === actor) this.#forget(id);

    const row = other ? undefined : await this.#row(actor);
    const last = row === undefined ? undefined : await this.#credentials(row);
    const id = randomUUID();
    const { server, port } = await this.#listen(id);
    const signIn = await startChatGPTSignIn({
      appName: APP_NAME, hostId: await this.#hostId(actor), redirectUri: `http://127.0.0.1:${String(port)}/auth/callback`,
      // the permissions are asked again when they were declined or taken back
      ...(last === undefined ? {} : { account: { clientId: last.clientId, subject: last.subject, ...(last.email === undefined ? {} : { email: last.email }) }, reconsent: !hasPlanUsage(last) }),
    });
    const timer = setTimeout(() => { this.#fail(id, 'The sign-in took too long; start again'); }, SIGN_IN_WINDOW);
    timer.unref();
    this.#pending.set(id, { actor, signIn, server, timer, state: { status: 'waiting' } });
    return { id, url: signIn.url };
  }

  /** How a person's sign-in is going. */
  status(actor: ActorId, id: string): ChatGPTSignInStatus {
    const pending = this.#pending.get(id);
    return pending?.actor === actor ? pending.state : { status: 'failed', problem: 'That sign-in is over; start again' };
  }

  /** Give up on a person's sign-in. Whether it was theirs and waiting. */
  cancel(actor: ActorId, id: string): boolean {
    const pending = this.#pending.get(id);
    if (pending?.actor !== actor || pending.state.status !== 'waiting') return false;
    this.#forget(id);
    return true;
  }

  /** Finish a sign-in with the address the person's browser was sent back to. */
  async finish(actor: ActorId, id: string, address: string): Promise<ChatGPTSignInStatus> {
    const pending = this.#pending.get(id);
    if (pending?.actor !== actor || pending.state.status !== 'waiting') return this.status(actor, id);
    pending.finishing ??= this.#finish(pending, id, address).finally(() => { pending.finishing = undefined; });
    return pending.finishing;
  }

  async #finish(pending: Pending, id: string, address: string): Promise<ChatGPTSignInStatus> {
    const { actor } = pending;
    let credentials: ChatGPTCredentials;
    try {
      credentials = await finishChatGPTSignIn(pending.signIn, address.trim(), this.#call());
    } catch (error) {
      // an address that isn't this sign-in's (a bad paste) leaves it waiting for the right one
      if (error instanceof ChatGPTAuthError && (error.code === 'invalid_callback' || error.code === 'state_mismatch')) return { status: 'waiting', problem: WRONG_ADDRESS };
      return this.#fail(id, wordsOf(error));
    }
    if (!hasPlanUsage(credentials)) return this.#fail(id, 'You signed in, but didn\'t let fnloom use your ChatGPT plan. Try again and allow it.');
    try {
      const models = await listPlan(credentials, this.#deps.fetch);
      await this.#keep(actor, credentials, { status: 'connected', models, modelsAt: this.#deps.clock(), problem: undefined });
    } catch (error) {
      this.#deps.log.warn('chatgpt.connect-failed', { actor, error: messageOf(error) });
      return this.#fail(id, wordsOf(error));
    }
    this.#sessions.delete(actor);
    this.#deps.log.info('chatgpt.connected', { actor });
    this.#settle(id, { status: 'connected' });
    this.#changed();
    return { status: 'connected' };
  }

  /** Disconnect a person's plan: the session ends at OpenAI too, when it can be reached (`ended`). */
  async disconnect(actor: ActorId): Promise<{ ended: boolean }> {
    const row = await this.#row(actor);
    if (row === undefined) return { ended: true };
    const ended = await (await this.#session(row)).signOut();
    this.#sessions.delete(actor);
    await this.#deps.store.table('chatgptPlans').update(actor, { status: 'disconnected', problem: undefined, models: [], updatedAt: this.#deps.clock() });
    this.#deps.log.info('chatgpt.disconnected', { actor, ended });
    this.#changed();
    return { ended };
  }

  /** Give up on every waiting sign-in (the hub stops). */
  stop(): void {
    for (const id of this.#pending.keys()) this.#forget(id);
  }

  // ─── Inside ─────────────────────────────────────────────────────────────────

  #row(actor: ActorId): Promise<ChatGPTPlanRecord | undefined> {
    return this.#deps.store.table('chatgptPlans').get(actor);
  }

  async #credentials(row: ChatGPTPlanRecord): Promise<ChatGPTCredentials> {
    const value = await this.#deps.secrets.reveal(row.secret);
    if (value === undefined) throw new ChatGPTAuthError('missing_secret', 'The ChatGPT sign-in is missing from the vault; sign in again', { signInNeeded: true });
    return compact(Credentials.parse(JSON.parse(value)));
  }

  /** The one live session of a person's sign-in: two would end each other's. */
  #session(row: ChatGPTPlanRecord): Promise<ChatGPTSession> {
    const { actor } = row;
    const open = this.#sessions.get(actor);
    if (open !== undefined) return open;
    const made = this.#credentials(row).then((credentials) => new ChatGPTSession({ credentials, onChange: (next) => this.#keep(actor, next, {}), ...this.#call() }));
    this.#sessions.set(actor, made);
    made.catch(() => { this.#sessions.delete(actor); });
    return made;
  }

  /** Store a sign-in and what is known of it. The new secret is in place before the old one goes. */
  async #keep(actor: ActorId, credentials: ChatGPTCredentials, change: Partial<Pick<ChatGPTPlanRecord, 'models' | 'modelsAt' | 'problem' | 'status'>>): Promise<void> {
    const { store, secrets, clock } = this.#deps;
    const table = store.table('chatgptPlans');
    const before = await table.get(actor);
    const secret = await secrets.store({ name: 'chatgpt-plan', owner: actor, value: JSON.stringify(credentials) });
    const { problem, ...known } = { status: 'connected' as const, models: [], modelsAt: 0, ...before, ...change };
    await table.put({
      ...known, actor, secret, updatedAt: clock(), ...(credentials.email === undefined ? {} : { email: credentials.email }), ...(problem === undefined ? {} : { problem }),
    });
    if (before !== undefined) await secrets.remove(before.secret);
  }

  /** A plan whose sign-in ended: its person is told to sign in again, and its models leave their picker. */
  async #expire(actor: ActorId, error: ChatGPTAuthError): Promise<void> {
    this.#sessions.delete(actor);
    const row = await this.#row(actor);
    if (row?.status !== 'connected') return;
    await this.#deps.store.table('chatgptPlans').update(actor, { status: 'expired', problem: 'Your ChatGPT sign-in has ended. Connect it again in Settings › Account.', updatedAt: this.#deps.clock() });
    this.#deps.log.info('chatgpt.expired', { actor, code: error.code });
    this.#changed();
  }

  /** Read the models a connected plan has now. */
  async #readModels(row: ChatGPTPlanRecord): Promise<void> {
    const session = await this.#session(row);
    const models = await planModels(session, this.#deps.fetch);
    await this.#deps.store.table('chatgptPlans').update(row.actor, { models, modelsAt: this.#deps.clock() });
    if (JSON.stringify(models) !== JSON.stringify(row.models)) this.#changed();
  }

  #call(): { fetch?: typeof fetch } {
    return this.#deps.fetch === undefined ? {} : { fetch: this.#deps.fetch };
  }

  /** A plan came, went or has other models: the hub AI is built again, and pages read what models there are. */
  #changed(): void {
    for (const watcher of this.#watchers) watcher();
  }

  /** This hub's id for OpenAI. */
  async #hostId(by: ActorId): Promise<string> {
    const options = this.#deps.store.table('hubOptions');
    const kept = await options.get(CHATGPT_HOST_OPTION);
    if (kept?.key === CHATGPT_HOST_OPTION) return kept.value;
    const made = createChatGPTHostId();
    await options.put({ key: CHATGPT_HOST_OPTION, value: made, setBy: by, updatedAt: this.#deps.clock() });
    return made;
  }

  /** Listen on this machine for a sign-in's callback. Where no port can be had, the person pastes the address. */
  async #listen(id: string): Promise<{ server: Server | undefined; port: number }> {
    const server = createServer((request, response) => {
      const pending = this.#pending.get(id);
      const url = URL.canParse(request.url ?? '', 'http://127.0.0.1') ? new URL(request.url ?? '', 'http://127.0.0.1') : undefined;
      // anything on this machine can call the port: only this sign-in's callback is heard
      if (pending === undefined || url?.pathname !== '/auth/callback' || url.searchParams.get('state') !== pending.signIn.state) {
        response.writeHead(404, { connection: 'close' }).end();
        return;
      }
      void this.finish(pending.actor, id, url.href).then((result) => {
        const words = result.status === 'connected' ? 'Your ChatGPT plan is connected. You can close this tab and go back to fnloom.' : result.problem ?? 'That didn\'t work. Go back to fnloom and try again.';
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' });
        response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>fnloom</title><p style="font:18px system-ui;margin:20vh auto;max-width:30rem;padding:0 1rem">${escapeHtml(words)}</p>`);
      });
    });
    try {
      await new Promise<void>((resolve, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', resolve);
      });
    } catch (error) {
      this.#deps.log.warn('chatgpt.listen-failed', { error: messageOf(error) });
      return { server: undefined, port: 1455 };
    }
    server.unref();
    const address = server.address();
    return { server, port: typeof address === 'object' && address !== null ? address.port : 1455 };
  }

  #fail(id: string, problem: string): ChatGPTSignInStatus {
    return this.#settle(id, { status: 'failed', problem });
  }

  /** End a sign-in, keeping how it went for the page that asks. */
  #settle(id: string, state: ChatGPTSignInStatus): ChatGPTSignInStatus {
    const pending = this.#pending.get(id);
    if (pending !== undefined) {
      pending.state = state;
      pending.server?.close();
      clearTimeout(pending.timer);
      setTimeout(() => { this.#pending.delete(id); }, SIGN_IN_WINDOW).unref();
    }
    return state;
  }

  #forget(id: string): void {
    const pending = this.#pending.get(id);
    pending?.server?.close();
    clearTimeout(pending?.timer);
    this.#pending.delete(id);
  }
}

/** `ChatGPTProvider` for everyone's plans at once: it lists the models any of them has, and calls go on their person's. */
class PlansProvider extends ChatGPTProvider {
  readonly priority = LAST_PRIORITY;
  readonly #listed: () => Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>>;

  constructor(options: ConstructorParameters<typeof ChatGPTProvider>[0], listed: () => Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>>) {
    super(options);
    this.#listed = listed;
  }

  override async listModels(config?: ChatGPTConfig): Promise<ModelInfo[]> {
    const byId = new Map((await this.#listed()).map(({ id, name }) => [id, name]));
    return [...byId].map(([id, name]) => this.planModel(id, name, config?.models ?? this.config.models));
  }
}

/** The models of one plan, as ChatGPT lists them. */
async function planModels(session: ChatGPTPlan, fetcher: typeof fetch | undefined): Promise<ChatGPTPlanRecord['models']> {
  const provider = new ChatGPTProvider({ session, models: openaiModels, ...(fetcher === undefined ? {} : { fetch: fetcher }) });
  return (await provider.listModels()).map(({ id, name }) => ({ id, name }));
}

/** The models of a plan just signed in to, whose token is new. */
function listPlan(credentials: ChatGPTCredentials, fetcher: typeof fetch | undefined): Promise<ChatGPTPlanRecord['models']> {
  return planModels({ token: () => Promise.resolve(credentials.accessToken ?? ''), renew: () => Promise.resolve() }, fetcher);
}

/** What went wrong, in aeye's words without the provider's name. */
function wordsOf(error: unknown): string {
  return messageOf(error).replace(/^\[chatgpt\]\s*/, '');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${String(char.charCodeAt(0))};`);
}
