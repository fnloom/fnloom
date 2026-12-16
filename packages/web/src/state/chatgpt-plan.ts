/**
 * Your own ChatGPT plan: how it is, and connecting it. ChatGPT sends the browser back to this computer's own address,
 * which the hub hears when it runs here too; from another device the page there can't load, and its address is pasted
 * (`finish`). While a sign-in waits, the hub is asked every two seconds how it went. The hub keeps it, so leaving the page
 * (or a phone reloading the app behind ChatGPT's page) doesn't lose it: `load` picks it up again.
 */
import { ref } from 'vue';
import type { ChatGPTPlanView, ChatGPTSignInStart, ChatGPTSignInStatus } from '@fnloom/core';
import type { ChatGPTPlanApi } from '../api/chatgpt-plan.ts';
import { Loaded, Task, type Outcome } from './loaded.ts';

/** How often the hub is asked how a sign-in went (ms). */
const ASK_EVERY = 2_000;

/** Your ChatGPT plan. */
export class ChatGPTPlanStore {
  readonly #api: ChatGPTPlanApi;
  readonly view = new Loaded<ChatGPTPlanView>();
  readonly starting = new Task();
  readonly finishing = new Task();
  readonly disconnecting = new Task();
  /** The sign-in that waits for you. */
  readonly waiting = ref<ChatGPTSignInStart | undefined>(undefined);
  /** Why the last sign-in, or the address pasted for it, didn't work. */
  readonly problem = ref('');
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(api: ChatGPTPlanApi) {
    this.#api = api;
  }

  async load(): Promise<void> {
    await this.view.load(() => this.#api.view.call({}), 'Couldn’t load your ChatGPT plan.', this.view.value.value !== undefined);
    const waiting = this.view.value.value?.waiting;
    if (waiting !== undefined && this.waiting.value === undefined) this.#await(waiting);
  }

  /** The page is open (again): load it, and go on asking about a sign-in that waits. */
  async resume(): Promise<void> {
    const { value } = this.waiting;
    if (value !== undefined) this.#askLater(value.id);
    await this.load();
  }

  /** Start signing in (`other`: to another account than last time); the page to open comes back. */
  async start(other = false): Promise<Outcome<ChatGPTSignInStart>> {
    this.problem.value = '';
    const started = await this.starting.run(() => this.#api.start.call(other ? { other } : {}), 'Couldn’t start signing in.');
    if (started.ok) this.#await(started.value);
    return started;
  }

  /** Finish with the address your browser was sent back to. Whether it connected. */
  async finish(address: string): Promise<boolean> {
    const waiting = this.waiting.value;
    if (waiting === undefined) return false;
    this.problem.value = '';
    const outcome = await this.finishing.run(() => this.#api.finish.call({ id: waiting.id, address }), 'Couldn’t finish signing in.');
    return outcome.ok && this.#heard(waiting.id, outcome.value);
  }

  /** Give up on the sign-in. */
  async cancel(): Promise<void> {
    const id = this.waiting.value?.id;
    this.leave();
    this.waiting.value = undefined;
    this.problem.value = '';
    // unheard, it ends by itself in ten minutes
    if (id !== undefined) await this.#api.cancel.call({ id }).catch(() => undefined);
  }

  /** Stop asking how it went (the page is left); the sign-in still waits. */
  leave(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Disconnect it. `ended`: ChatGPT confirmed it there too. */
  async disconnect(): Promise<Outcome<{ ended: boolean }>> {
    const done = await this.disconnecting.run(() => this.#api.disconnect.call({}), 'Couldn’t disconnect.');
    await this.load();
    return done;
  }

  #await(signIn: ChatGPTSignInStart): void {
    this.waiting.value = signIn;
    this.#askLater(signIn.id);
  }

  #askLater(id: string): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      void this.#api.status.call({ id }).then((status) => { this.#heard(id, status); }, () => undefined).finally(() => {
        // not when the page was left meanwhile
        if (this.waiting.value?.id === id && this.#timer !== undefined) this.#askLater(id);
      });
    }, ASK_EVERY);
  }

  /** Take in how a sign-in is going. Whether it connected. */
  #heard(id: string, { status, problem }: ChatGPTSignInStatus): boolean {
    if (this.waiting.value?.id !== id) return false;
    if (problem !== undefined) this.problem.value = problem;
    if (status === 'waiting') return false;
    clearTimeout(this.#timer);
    this.waiting.value = undefined;
    void this.load();
    return status === 'connected';
  }
}
