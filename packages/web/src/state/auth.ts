/**
 * Signing in and staying signed in. `SignInForm` drives the sign-in page: whether the hub still needs its admin
 * account, the form's checks (the endpoint's own body schemas, so the page and the hub agree) and submitting.
 * "Remember me" keeps the session past the browser closing and keeps the email for the next sign-in; the password is
 * left to the browser's password manager.
 * `SessionKeeper` refreshes the access token shortly before it expires (and before the socket connects with one that
 * is about to), and signs out.
 *
 * Every tab shares one stored session, and the hub treats a refresh token used twice as stolen (it ends the whole
 * sign-in). So a refresh runs under a lock shared by the app's tabs (`TabLock`): one tab refreshes while the others
 * wait, and each reads the stored session again once it holds the lock, taking the tokens another tab already got.
 */
import { ApiError } from '@ayepi/core';
import { hubWebSpec, type SetupState, type SignInOption } from '@fnloom/core';
import { ref, shallowRef, watch, type WatchStopHandle } from 'vue';
import { z } from 'zod';
import { BEFORE_SIGN_IN, type AuthApi } from '../api/auth.ts';
import { redeemDevSignIn, type DevSignInRedeemed } from './dev-sign-in.ts';
import { checkForm, problemText, type FieldProblems } from './problems.ts';
import { readStored, type KeyValueStore } from './persisted.ts';
import type { SessionStore } from './session.ts';

/** The admin form's schema; sign-in uses its email and password. */
const CreateAdmin = hubWebSpec.endpoints.createAdmin.cfg.body;
const SignIn = hubWebSpec.endpoints.signIn.cfg.body;

/**
 * What the sign-in form holds. `remember` is "Remember me" (true when left out); `setup` is the setup code a new
 * hub asks for before its admin account is made (from the link in its log, or typed in).
 */
export interface SignInInput {
  email: string;
  password: string;
  name: string;
  setup?: string;
  remember?: boolean;
}

/** Where the last sign-in's choice is kept. */
export const SIGN_IN_KEY = 'harness.sign-in';

/** The last sign-in's choice: "Remember me", and the email when it was ticked. */
export const RememberedSignIn = z.object({ remember: z.boolean(), email: z.string().optional() });
export type RememberedSignIn = z.infer<typeof RememberedSignIn>;

/** The fields that can have a problem. */
export type SignInField = Exclude<keyof SignInInput, 'remember'>;

/**
 * The sign-in page's state. Besides the password form, it offers the other ways to sign in the hub's identity providers
 * give (`setup.signInOptions`, from an extension): an option's button is a plain link to its start on the hub, and the
 * provider's way back comes to the sign-in page with a one-time code in the URL fragment (`#signin=`), which
 * `finishHandoff` swaps for tokens at once (it works once, and only in the browser the sign-in finished in, which holds
 * its cookie), or with `?problem=` when the sign-in was refused.
 */
export class SignInForm {
  readonly #api: Pick<AuthApi, 'setup' | 'createAdmin' | 'signIn' | 'redeemSignIn' | 'redeemPhoneSignIn' | 'phoneSignInWho'>;
  readonly #session: SessionStore;
  readonly #store: KeyValueStore | undefined;

  /** The last sign-in's choice, to fill the form with: "Remember me" ticked and its email, or unticked and empty. */
  readonly remembered: RememberedSignIn;
  /** What the hub says about itself; undefined until loaded. */
  readonly setup = shallowRef<SetupState | undefined>();
  readonly loading = ref(true);
  readonly busy = ref(false);
  /** A problem with the whole form (wrong password, the hub unreachable). */
  readonly problem = ref('');
  /** A problem with one field. */
  readonly fields = shallowRef<FieldProblems<SignInField>>({});

  /** `store` keeps the last sign-in's choice; without it the form starts with "Remember me" ticked and no email. */
  constructor(api: Pick<AuthApi, 'setup' | 'createAdmin' | 'signIn' | 'redeemSignIn' | 'redeemPhoneSignIn' | 'phoneSignInWho'>, session: SessionStore, store?: KeyValueStore) {
    this.#api = api;
    this.#session = session;
    this.#store = store;
    this.remembered = (store === undefined ? undefined : readStored(store, SIGN_IN_KEY, RememberedSignIn)) ?? { remember: true };
  }

  /** Whether this hub still needs its admin account made. */
  get needsAdmin(): boolean {
    return this.setup.value?.needsAdmin === true;
  }

  /** The other ways to sign in to offer, in the hub's order. */
  get options(): readonly SignInOption[] {
    return this.setup.value?.signInOptions ?? [];
  }

  /**
   * Finish a sign-in through an identity provider: swap the one-time code its way back put in the fragment for tokens,
   * kept as "Remember me" was last left. Resolves whether the person is now signed in.
   */
  async finishHandoff(code: string): Promise<boolean> {
    this.busy.value = true;
    this.problem.value = '';
    try {
      this.#session.keep(await this.#api.redeemSignIn.call({ code }, BEFORE_SIGN_IN), this.remembered.remember);
      return true;
    } catch (error) {
      this.problem.value = problemText(error, 'That sign-in didn’t finish. Sign in again.');
      return false;
    } finally {
      this.busy.value = false;
    }
  }

  /**
   * Sign in with a dev sign-in link (`#dev=`, development hubs only, `state/dev-sign-in.ts`): kept as a remembered
   * sign-in. Resolves the page the link asks for ('' when none), or undefined when it didn't sign in (`problem` says why).
   */
  async finishDevSignIn(token: string, redeem: (token: string) => Promise<DevSignInRedeemed> = redeemDevSignIn): Promise<string | undefined> {
    this.busy.value = true;
    this.problem.value = '';
    try {
      const redeemed = await redeem(token);
      this.#session.keep(redeemed.tokens, true);
      return redeemed.to ?? '';
    } catch (error) {
      this.problem.value = problemText(error, 'That dev sign-in link didn’t work. Make a new one: npm run dev:link.');
      return undefined;
    } finally {
      this.busy.value = false;
    }
  }

  /** A phone sign-in link waiting for the person's yes: its token and whose account it signs in to. */
  readonly phoneAsk = shallowRef<{ token: string; name: string; email: string } | undefined>(undefined);

  /**
   * A phone sign-in link was opened (its token was in the fragment, `#phone=`): ask the hub whose account it signs in
   * to, without using it, so the page asks "Sign in as … on this device?" first. Resolves whether it can be used.
   */
  async askPhoneSignIn(token: string): Promise<boolean> {
    this.busy.value = true;
    this.problem.value = '';
    try {
      const who = await this.#api.phoneSignInWho.call({ token }, BEFORE_SIGN_IN);
      this.phoneAsk.value = { token, ...who };
      return true;
    } catch (error) {
      this.problem.value = problemText(error, 'That sign-in link didn’t work. Make a new one on the computer, or sign in with your password.');
      return false;
    } finally {
      this.busy.value = false;
    }
  }

  /** The person said no: the link stays unused, and the password form shows. */
  declinePhoneSignIn(): void { this.phoneAsk.value = undefined; }

  /**
   * Sign in on a phone with the one-tap link an admin made on the computer, once the person said yes:
   * kept as a remembered sign-in, since the phone is the person's own. Resolves whether the person is now signed in.
   */
  async finishPhoneSignIn(token: string): Promise<boolean> {
    this.busy.value = true;
    this.problem.value = '';
    try {
      this.#session.keep(await this.#api.redeemPhoneSignIn.call({ token }, BEFORE_SIGN_IN), true);
      this.phoneAsk.value = undefined;
      return true;
    } catch (error) {
      this.phoneAsk.value = undefined;
      this.problem.value = problemText(error, 'That sign-in link didn’t work. Make a new one on the computer, or sign in with your password.');
      return false;
    } finally {
      this.busy.value = false;
    }
  }

  /** Ask the hub whether it needs its admin account. */
  async load(): Promise<void> {
    this.loading.value = true;
    this.problem.value = '';
    try {
      this.setup.value = await this.#api.setup.call(BEFORE_SIGN_IN);
    } catch (error) {
      this.problem.value = problemText(error);
    } finally {
      this.loading.value = false;
    }
  }

  /** Check and send the form; resolves whether the person is now signed in. */
  async submit(input: SignInInput): Promise<boolean> {
    const checked = this.needsAdmin ? checkForm(CreateAdmin, input) : checkForm(SignIn, input);
    this.fields.value = checked.ok ? {} : checked.problems;
    this.problem.value = '';
    if (!checked.ok) { return false; }
    this.busy.value = true;
    try {
      const tokens = this.needsAdmin
        ? await this.#api.createAdmin.call({ email: input.email, name: input.name, password: input.password, setup: input.setup ?? '' }, BEFORE_SIGN_IN)
        : await this.#api.signIn.call({ email: input.email, password: input.password }, BEFORE_SIGN_IN);
      const remember = input.remember ?? true;
      this.#session.keep(tokens, remember);
      this.#store?.setItem(SIGN_IN_KEY, JSON.stringify(remember ? { remember, email: input.email } : { remember }));
      return true;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't sign in. Try again.");
      return false;
    } finally {
      this.busy.value = false;
    }
  }
}

/** When to refresh: this long before the access token expires. */
export const REFRESH_AHEAD = 60_000;

/** The name of the lock the app's tabs take to refresh. */
export const REFRESH_LOCK = 'harness.refresh';

/** A lock shared by the app's tabs: `run` waits for it, runs `task` holding it, and lets it go when the task settles. */
export interface TabLock {
  run<T>(name: string, task: () => Promise<T>): Promise<T>;
}

/** A lock for this tab alone: tasks under one name run one after another. */
export class LocalLock implements TabLock {
  readonly #tails = new Map<string, Promise<unknown>>();

  run<T>(name: string, task: () => Promise<T>): Promise<T> {
    const result = (this.#tails.get(name) ?? Promise.resolve()).catch(() => undefined).then(task);
    this.#tails.set(name, result);
    return result;
  }
}

/** The browser's Web Locks, shared by every tab of the app; this tab's own lock where they aren't available. */
export class BrowserLock implements TabLock {
  readonly #locks: LockManager | undefined;
  readonly #local = new LocalLock();

  constructor(navigator: Partial<Pick<Navigator, 'locks'>> | undefined) {
    this.#locks = navigator?.locks;
  }

  run<T>(name: string, task: () => Promise<T>): Promise<T> {
    // the lock resolves with what the task resolves with (its promise, which `then` flattens)
    return this.#locks === undefined ? this.#local.run(name, task) : this.#locks.request(name, task).then((result) => result);
  }
}

/** Why a refresh is asked for: the token is due (the timer), or the hub refused it (a call answered 401). */
export type RefreshReason = 'due' | 'refused';

/**
 * How long one refresh call may take before it is given up and tried again. A phone that wakes from sleep can send the
 * call on a connection that died while it slept, and the browser then waits minutes for an answer that never comes;
 * meanwhile every other call is refused with the expired token and waits on this refresh.
 */
export const REFRESH_TIMEOUT = 8_000;

/** The waits between refresh tries when the hub can't be reached (the network still waking, the hub restarting). */
export const REFRESH_WAITS: readonly number[] = [1_000, 3_000];

/** When the hub stayed out of reach for every try, the next due refresh is tried this much later. */
export const REFRESH_AGAIN = 15_000;

/** Timing for `SessionKeeper`'s refresh, injected by tests. */
export interface RefreshTiming {
  readonly timeout?: number;
  readonly waits?: readonly number[];
  readonly again?: number;
}

/**
 * Whether the hub answered the refresh and refused it (the sign-in ended, the refresh token was spent or is unknown),
 * as opposed to never answering (no network, a timeout) or failing itself (5xx): only a refusal ends the session.
 */
export function refreshRefused(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

/** Settle with `work`, or reject once `ms` pass (aborting `work` through its signal). */
async function withinTime<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { abort.abort(); reject(new ApiError(0, 'DISCONNECTED', 'the refresh took too long')); }, ms);
  });
  try {
    return await Promise.race([work(abort.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keeps the session's access token fresh, and signs out. */
export class SessionKeeper {
  readonly #api: Pick<AuthApi, 'refresh' | 'signOut'>;
  readonly #session: SessionStore;
  readonly #now: () => number;
  readonly #lock: TabLock;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopWatch: WatchStopHandle | undefined;
  /** The refresh in flight, shared by everyone who wants one (the timer, the socket, a refused call). */
  #refreshing: Promise<boolean> | undefined;

  readonly #timing: Required<RefreshTiming>;

  constructor(api: Pick<AuthApi, 'refresh' | 'signOut'>, session: SessionStore, now: () => number = Date.now, lock: TabLock = new LocalLock(), timing: RefreshTiming = {}) {
    this.#api = api;
    this.#session = session;
    this.#now = now;
    this.#lock = lock;
    this.#timing = { timeout: timing.timeout ?? REFRESH_TIMEOUT, waits: timing.waits ?? REFRESH_WAITS, again: timing.again ?? REFRESH_AGAIN };
  }

  /** Start refreshing whenever a token is near its end. */
  start(): void {
    this.#stopWatch ??= watch(this.#session.expiresAt, (at) => { this.#schedule(at); }, { immediate: true });
  }

  /** Stop refreshing. */
  stop(): void {
    this.#stopWatch?.();
    this.#stopWatch = undefined;
    clearTimeout(this.#timer);
  }

  /**
   * Swap the refresh token for new tokens, holding the tabs' lock. Once it holds the lock it reads the stored session
   * again: when another tab rotated the tokens meanwhile (or, for a due refresh, they are no longer due) it keeps
   * those. Each call to the hub is given up after a while and tried again a few times (`RefreshTiming`), so a call
   * lost on a dead connection never holds the lock, and every call waiting on it, for good. Only the hub refusing the
   * refresh token signs out; when the hub can't be reached the session is kept (false for now, tried again soon).
   * Resolves whether this tab has a fresh token.
   */
  refresh(reason: RefreshReason = 'due'): Promise<boolean> {
    const before = this.#session.refreshToken.value;
    return this.#lock.run(REFRESH_LOCK, async () => {
      this.#session.reload();
      const token = this.#session.refreshToken.value;
      if (token === '') { return false; }
      if (token !== before || (reason === 'due' && !this.#due())) { return true; }
      const { timeout, waits, again } = this.#timing;
      for (let attempt = 0; ; attempt++) {
        try {
          this.#session.keep(await withinTime(timeout, (signal) => this.#api.refresh.call({ refresh: token }, { ...BEFORE_SIGN_IN, signal })));
          return true;
        } catch (error) {
          if (refreshRefused(error)) {
            this.#session.forget();
            return false;
          }
          const wait = waits[attempt];
          if (wait === undefined) { break; }
          await new Promise((resolve) => { setTimeout(resolve, wait); });
        }
      }
      // out of reach every time: keep the session, and try again a little later
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => { void this.#shared('due'); }, again);
      return false;
    });
  }

  /**
   * The hub refused this tab's access token (a call answered 401): refresh once, however many calls were refused at
   * the same moment. A refused refresh forgets the session, and the app returns to sign-in.
   */
  recover(): Promise<boolean> {
    return this.#shared('refused');
  }

  /**
   * Whether the access token has expired or expires within `REFRESH_AHEAD`: a socket opened with it now would be
   * refused (the hub refuses the upgrade, and the browser sees only a close). False when signed out.
   */
  due(): boolean {
    return this.#due();
  }

  /**
   * Make sure the access token is fresh before something uses it (the socket connecting): refresh when it is `due`,
   * joining a refresh already in flight (the timer's, or a refused call's), and resolve at once, with no call to the
   * hub, when it is fresh. Resolves whether this tab has a fresh token.
   */
  fresh(): Promise<boolean> {
    if (this.#refreshing !== undefined) { return this.#refreshing; }
    if (!this.#due()) { return Promise.resolve(this.#session.signedIn.value); }
    return this.#shared('due');
  }

  /** One refresh at a time in this tab: a second asker joins the one in flight. */
  #shared(reason: RefreshReason): Promise<boolean> {
    this.#refreshing ??= this.refresh(reason).finally(() => { this.#refreshing = undefined; });
    return this.#refreshing;
  }

  /** Sign out on the hub (best effort) and forget the tokens here. */
  async signOut(): Promise<void> {
    try {
      await this.#api.signOut.call();
    } catch {
      // the tokens are forgotten either way; the hub expires them
    }
    this.#session.forget();
  }

  /** Whether the access token is within `REFRESH_AHEAD` of expiring. */
  #due(): boolean {
    const at = this.#session.expiresAt.value;
    return at !== undefined && at - REFRESH_AHEAD <= this.#now();
  }

  #schedule(at: number | undefined): void {
    clearTimeout(this.#timer);
    if (at === undefined) { return; }
    this.#timer = setTimeout(() => { void this.#shared('due'); }, Math.max(0, at - REFRESH_AHEAD - this.#now()));
  }
}
