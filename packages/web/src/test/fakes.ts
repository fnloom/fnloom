/**
 * Test doubles for the web app: callers that answer from a function and record their calls, an in-memory storage,
 * a connection whose status a test sets, and a full set of stores built on them.
 */
import type { Plugin } from 'vue';
import { EXTENSIONS } from '../extensions/inject.ts';
import { CapabilitySet, PERSONAL_CAPABILITIES } from '../extensions/capabilities.ts';
import { Extensions } from '../extensions/registry.ts';
import type { CallArgs, CallReturn } from '@ayepi/core';
import { ActorId, AuthSessionId, effectiveLimits, LIMITS_DEFAULT, MessageId, Notification, NOTIFY_ME_DEFAULT, RunId, SessionId, Tokens, type HttpsView, type HubLicenseView, type SpendBy, type SpendPeriod, type SpendReport, type SystemPageView, type ToolUsageReport, type UserEvent } from '@fnloom/core';
import type { HubWebSpec } from '@fnloom/core';
import { createHub, type CallerOf, type Connection, type Endpoint } from '../api/client.ts';
import { SessionKeeper, SignInForm } from '../state/auth.ts';
import { AccountStore } from '../state/account.ts';
import { ConnectionStore } from '../state/connection.ts';
import { PushStore, type PushKeys, type PushPlatform } from '../state/push.ts';
import { ChatGPTPlanStore } from '../state/chatgpt-plan.ts';
import { NoticesStore } from '../state/notices.ts';
import { HttpsStore } from '../state/https.ts';
import { UpdatesStore } from '../state/updates.ts';
import { BackupsStore } from '../state/backups.ts';
import { LicenseStore } from '../state/license.ts';
import { MarketplaceStore } from '../admin/state/marketplace.ts';
import { InstallStore, type InstallPlatform, type InstallPrompt } from '../state/install.ts';
import { InboxStore } from '../state/inbox.ts';
import { LayoutStore } from '../state/layout.ts';
import type { KeyValueStore } from '../state/persisted.ts';
import { SessionStore } from '../state/session.ts';
import type { Stores } from '../state/stores.ts';
import { GuideStore } from '../guide/state/guide.ts';
import { freshFacts } from '../guide/test/facts.ts';
import { ThemeStore, type DeviceQuery } from '../state/theme.ts';
import { Toasts } from '../state/toasts.ts';
import { fakeChat } from '../chat/test/fakes.ts';
import { fakeAdmin } from '../admin/test/fakes.ts';
import { fakeResources } from '../resources/test/fakes.ts';
import { fakeContext, fakeInsight } from '../context/test/fakes.ts';
import { fakeSources } from '../context/sources/test/fakes.ts';
import { fakeFnsApi } from '../fns/test/fakes.ts';
import { FnInfoStore } from '../fns/state/fn-info.ts';
import { FnNotices } from '../fns/state/fn-notices.ts';
import { ModelNamesStore } from '../fns/state/model-names.ts';
import { LlmFnsStore } from '../fns/state/llm-fns.ts';
import { DataStore } from '../data/state/data.ts';
import { fakeDataApi } from '../data/test/fakes.ts';
import { fakeVaultApi } from '../vault/test/fakes.ts';
import { VaultStore } from '../vault/state.ts';
import { IdentityStore } from '../state/identity.ts';
import { OutsideImagesStore } from '../state/outside-images.ts';
import { SpendingStore } from '../state/spending.ts';
import { ModelVisibilityStore } from '../state/model-visibility.ts';
import { LimitsStore } from '../state/limits.ts';
import { GraphStore } from '../graph/state/graph.ts';
import { RunPageStore } from '../runs/store.ts';
import { RunControlsStore } from '../runs/controls.ts';
import { fakeGraphApi } from '../graph/test/fakes.ts';
import { ClientLogs } from '../state/client-logs.ts';
import { SystemPagesStore } from '../system-pages/store.ts';

type EndpointOf<K extends Endpoint> = HubWebSpec['endpoints'][K];

/** A caller of endpoint `K` that answers with `impl` and keeps every call's arguments in `calls`. */
export interface FakeCaller<K extends Endpoint> extends CallerOf<K> {
  readonly calls: CallArgs<EndpointOf<K>>[];
}

/** Make a fake caller for endpoint `K`. */
export function fakeCaller<K extends Endpoint>(impl: (...args: CallArgs<EndpointOf<K>>) => CallReturn<EndpointOf<K>>): FakeCaller<K> {
  const calls: CallArgs<EndpointOf<K>>[] = [];
  return {
    calls,
    call: (...args) => { calls.push(args); return impl(...args); },
    cancel: () => undefined,
    invalidate: () => undefined,
    pending: 0,
  };
}

/**
 * Answers held back the way a `lastOnly` caller holds them: `next(result)` is an answer still on its way, which
 * resolves when the test settles it (`settle`, oldest first). A newer `next`, or `cancel`, makes the answers still
 * waiting reject with an `AbortError`, as a superseded or cancelled call does. Give a fake caller `next` as its answer
 * and `cancel` as its cancel.
 */
export function supersedingAnswers<R>(): { readonly next: (result: R) => Promise<R>; readonly cancel: () => void; readonly settle: () => Promise<void> } {
  const waiting: Array<{ go: () => void; stop: (error: unknown) => void }> = [];
  const cancel = (): void => { for (const w of waiting.splice(0)) { w.stop(new DOMException('superseded', 'AbortError')); } };
  return {
    next: (result) => {
      cancel();
      return new Promise<R>((resolve, reject) => { waiting.push({ go: () => { resolve(result); }, stop: reject }); });
    },
    cancel,
    settle: async () => { waiting.shift()?.go(); await Promise.resolve(); },
  };
}

/** A caller of endpoint `K` that fails every call with `error`. */
export function failingCaller<K extends Endpoint>(error: unknown): FakeCaller<K> {
  return fakeCaller<K>(() => { throw error; });
}

/** Storage backed by a map. */
export function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { readonly data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

/** A connection whose status the test sets with `set`. */
export function fakeConnection(initial: 'online' | 'offline' = 'online'): Connection & { set(status: 'online' | 'offline'): void } {
  let status = initial;
  const listeners = new Set<(status: 'online' | 'offline') => void>();
  return {
    get status() { return status; },
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (next) => { status = next; for (const listener of listeners) { listener(next); } },
  };
}

/** A media query list whose `matches` the test sets with `set`. */
export function fakeMedia(matches = false): { media: () => DeviceQuery; set(matches: boolean): void } {
  let current = matches;
  const listeners = new Set<(event: { readonly matches: boolean }) => void>();
  const list: DeviceQuery = {
    get matches() { return current; },
    addEventListener: (_type, listener) => { listeners.add(listener); },
    removeEventListener: (_type, listener) => { listeners.delete(listener); },
  };
  return {
    media: () => list,
    set: (next) => { current = next; for (const listener of listeners) { listener({ matches: next }); } },
  };
}

/** Tokens for a signed-in admin. */
export function tokens(overrides: Partial<Tokens> = {}): Tokens {
  return Tokens.parse({
    access: 'access.token', refresh: 'refresh-token', expiresIn: 900_000,
    user: { id: 'act_ada', kind: 'user', name: 'Ada Lovelace', email: 'ada@example.com', role: 'admin' },
    ...overrides,
  });
}

let nextNotification = 1;
/** A notification, parsed through the hub's schema so its ids are the real branded types. */
export function notification(overrides: Partial<Record<keyof Notification, unknown>> = {}): Notification {
  const n = nextNotification++;
  return Notification.parse({
    id: `ntf_${n}`, user: 'act_ada', reason: 'turn-finished', title: `Notification ${n}`, body: 'Done.', link: { session: 'ses_1' },
    read: false, pushed: false, createdAt: 1_700_000_000_000 + n, ...overrides,
  });
}

/** The callers the stores use, each answering with a sensible default. */
/** A spend report: two groups, the costlier first, a trend each. */
export function spendReport(overrides: { by?: SpendBy; period?: SpendPeriod } = {}): SpendReport {
  const by = overrides.by ?? 'model';
  return {
    by, period: overrides.period ?? 'month', total: 1.25, calls: 30, buckets: [0, 1, 2],
    lines: [
      { key: by === 'provider' ? 'anthropic' : by === 'person' ? 'act_ada' : by === 'chat' ? 'ses_1' : 'claude-x', ...(by === 'chat' ? { label: 'Plan' } : by === 'person' ? { label: 'Ada' } : {}), cost: 1, calls: 20, failed: 2, tokens: 120_000, trend: [0.2, 0.3, 0.5] },
      { key: by === 'provider' ? 'openrouter' : by === 'person' ? 'act_bo' : by === 'chat' ? 'ses_2' : 'small-y', cost: 0.25, calls: 10, failed: 0, tokens: 400_000, trend: [0, 0.25, 0] },
    ],
  };
}

/** A tool usage report: one fn with a large result, one with a big definition. */
export function toolUsageReport(): ToolUsageReport {
  return {
    total: 2, other: { system: 0.3, history: 0.4, reasoning: 0.2, text: 0.1 },
    rows: [
      { fn: 'fs/read', calls: 12, inputTokens: 300_000, outputTokens: 600, cachedTokens: 20_000, definitionCost: 0.01, argsCost: 0.01, resultCost: 0.78, resultReads: 39, cost: 0.8, share: 0.4, estimated: false, definitionTokens: 200, largestResult: 40_000, flags: ['big-result'] },
      { fn: 'hub/ctx_search', calls: 2, inputTokens: 90_000, outputTokens: 80, cachedTokens: 0, definitionCost: 0.19, argsCost: 0.005, resultCost: 0.005, resultReads: 2, cost: 0.2, share: 0.1, estimated: true, definitionTokens: 1_200, largestResult: 300, flags: ['big-definition'] },
    ],
    biggest: [{ fn: 'fs/read', tokens: 40_000, cost: 0.12, agentRun: RunId.parse('run_agent'), run: RunId.parse('run_read'), at: 0 }],
  };
}

export function fakeApi() {
  return {
    auth: {
      setup: fakeCaller<'setup'>(() => Promise.resolve({ needsAdmin: false, name: 'Test hub', version: '1.0.0', signInOptions: [] })),
      createAdmin: fakeCaller<'createAdmin'>(() => Promise.resolve(tokens())),
      signIn: fakeCaller<'signIn'>(() => Promise.resolve(tokens())),
      refresh: fakeCaller<'refresh'>(() => Promise.resolve(tokens({ access: 'access.fresh' }))),
      redeemSignIn: fakeCaller<'redeemSignIn'>(() => Promise.resolve(tokens({ access: 'access.sso' }))),
      redeemPhoneSignIn: fakeCaller<'redeemPhoneSignIn'>(() => Promise.resolve(tokens({ access: 'access.phone' }))),
      phoneSignInWho: fakeCaller<'phoneSignInWho'>(() => Promise.resolve({ name: 'Ada', email: 'ada@example.com' })),
      signOut: fakeCaller<'signOut'>(() => Promise.resolve()),
      me: fakeCaller<'me'>(() => Promise.resolve(tokens().user)),
      account: fakeCaller<'account'>(() => Promise.resolve({
        ...tokens().user, disabled: false, createdAt: 0, breakGlass: false, password: false,
        identities: [{ provider: 'acme', label: 'Acme', email: tokens().user.email, lastSignInAt: 0 }], groups: [{ id: ActorId.parse('act_team'), name: 'Team', synced: true }],
      })),
      setPlace: fakeCaller<'setPlace'>(({ source, ...place }) => Promise.resolve({ ...tokens().user, ...place, placeSource: source === 'manual' ? 'manual' as const : 'device' as const })),
      hubClock: fakeCaller<'hubClock'>(() => Promise.resolve({ now: Date.now() })),
      changePassword: fakeCaller<'changePassword'>(() => Promise.resolve({ signedOut: 1 })),
      signedInDevices: fakeCaller<'signedInDevices'>(() => Promise.resolve([
        { id: AuthSessionId.parse('aus_here'), device: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36', signedInAt: 0, lastSeenAt: 0, current: true },
        { id: AuthSessionId.parse('aus_phone'), device: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1', signedInAt: 0, lastSeenAt: 0, current: false },
      ])),
      signOutDevice: fakeCaller<'signOutDevice'>(() => Promise.resolve({ signedOut: 1 })),
      signOutOtherDevices: fakeCaller<'signOutOtherDevices'>(() => Promise.resolve({ signedOut: 1 })),
    },
    identity: {
      identity: fakeCaller<'identity'>(() => Promise.resolve({ name: 'Test hub', source: 'setting' as const, version: '1.0.0' })),
      setHubName: fakeCaller<'setHubName'>(({ name }) => Promise.resolve({ name: name ?? 'fnloom', source: name === null ? 'default' as const : 'setting' as const, version: '1.0.0' })),
      hubTimeZone: fakeCaller<'hubTimeZone'>(() => Promise.resolve({ timeZone: 'UTC', source: 'machine' as const, machine: 'UTC' })),
      setHubTimeZone: fakeCaller<'setHubTimeZone'>(({ timeZone }) => Promise.resolve(timeZone === null ? { timeZone: 'UTC', source: 'machine' as const, machine: 'UTC' } : { timeZone, source: 'setting' as const, machine: 'UTC' })),
    },
    spending: {
      spendingVisibility: fakeCaller<'spendingVisibility'>(() => Promise.resolve({ value: 'own-and-limits' as const })),
      setSpendingVisibility: fakeCaller<'setSpendingVisibility'>(({ value }) => Promise.resolve({ value, setBy: tokens().user.id, updatedAt: 1 })),
      requestWarning: fakeCaller<'requestWarning'>(() => Promise.resolve({ on: false, value: {} })),
      setRequestWarning: fakeCaller<'setRequestWarning'>(({ value }) => Promise.resolve({ on: value.threshold !== undefined, value, setBy: tokens().user.id, updatedAt: 1 })),
      mySpending: fakeCaller<'mySpending'>(({ by, period }) => Promise.resolve(spendReport({ by, ...(period === undefined ? {} : { period }) }))),
      spending: fakeCaller<'spending'>(({ by, period }) => Promise.resolve(spendReport({ by, ...(period === undefined ? {} : { period }) }))),
      toolUsage: fakeCaller<'toolUsage'>(() => Promise.resolve(toolUsageReport())),
    },
    modelVisibility: {
      modelVisibility: fakeCaller<'modelVisibility'>(() => Promise.resolve({ value: { who: 'everyone' as const, except: [] }, shown: true })),
      setModelVisibility: fakeCaller<'setModelVisibility'>(({ value }) => Promise.resolve({ value, setBy: tokens().user.id, updatedAt: 1, shown: true })),
    },
    outsideImages: {
      outsideImages: fakeCaller<'outsideImages'>(() => Promise.resolve({ value: 'ask' as const })),
      setOutsideImages: fakeCaller<'setOutsideImages'>(({ value }) => Promise.resolve({ value, setBy: tokens().user.id, updatedAt: 1 })),
    },
    limits: {
      limitSettings: fakeCaller<'limitSettings'>(() => Promise.resolve({ value: LIMITS_DEFAULT, effective: effectiveLimits(LIMITS_DEFAULT) })),
      setLimitSettings: fakeCaller<'setLimitSettings'>(({ value }) => Promise.resolve({ value, effective: effectiveLimits(value), setBy: tokens().user.id, updatedAt: 1 })),
      changeLimit: fakeCaller<'changeLimit'>((body) => Promise.resolve({ kind: body.kind, value: body.value, ...(body.carryOn === true ? { carriedOn: body.kind.startsWith('subagent') ? 'resumed' as const : 'continued' as const } : {}), message: 'Changed.' })),
      requestLimit: fakeCaller<'requestLimit'>(() => Promise.resolve({ asked: 1 })),
      subagentView: fakeCaller<'subagentView'>(() => Promise.reject(new Error('No such subagent.'))),
    },
    updates: {
      updates: fakeCaller<'updates'>(() => Promise.resolve(UPDATES_VIEW)),
      checkUpdates: fakeCaller<'checkUpdates'>(() => Promise.resolve(UPDATES_VIEW)),
      setUpdateSettings: fakeCaller<'setUpdateSettings'>((change) => Promise.resolve({ ...UPDATES_VIEW, settings: { ...UPDATES_VIEW.settings, ...Object.fromEntries(Object.entries(change ?? {}).filter(([, v]) => v !== undefined)) } })),
      checkCompatibility: fakeCaller<'checkCompatibility'>(() => Promise.resolve(UPDATES_VIEW)),
      installUpdate: fakeCaller<'installUpdate'>(() => Promise.resolve(UPDATES_VIEW)),
      answerUpdateAsk: fakeCaller<'answerUpdateAsk'>(() => Promise.resolve(UPDATES_VIEW)),
      stopUpdateWork: fakeCaller<'stopUpdateWork'>(() => Promise.resolve(UPDATES_VIEW)),
      moveUpdateWork: fakeCaller<'moveUpdateWork'>(() => Promise.resolve(UPDATES_VIEW)),
      finishUpdateDrain: fakeCaller<'finishUpdateDrain'>(() => Promise.resolve(UPDATES_VIEW)),
      updateActionDone: fakeCaller<'updateActionDone'>(() => Promise.resolve(UPDATES_VIEW)),
      rollbackUpdate: fakeCaller<'rollbackUpdate'>(() => Promise.resolve(UPDATES_VIEW)),
      restoreUpdateBackup: fakeCaller<'restoreUpdateBackup'>(() => Promise.resolve(UPDATES_VIEW)),
    },
    backups: {
      hubBackups: fakeCaller<'hubBackups'>(() => Promise.resolve(BACKUPS_VIEW)),
      makeHubBackup: fakeCaller<'makeHubBackup'>(() => Promise.resolve({ ...BACKUPS_VIEW, current: { startedAt: 0, by: 'act_admin', step: 'Starting', done: 0, total: 0 } })),
    },
    license: {
      hubLicense: fakeCaller<'hubLicense'>(() => Promise.resolve(LICENSE_VIEW)),
      enterHubLicense: fakeCaller<'enterHubLicense'>(() => Promise.resolve(LICENSE_VIEW)),
      removeHubLicense: fakeCaller<'removeHubLicense'>(() => Promise.resolve(LICENSE_VIEW)),
      checkHubLicense: fakeCaller<'checkHubLicense'>(() => Promise.resolve(LICENSE_VIEW)),
      hubLicenseReleases: fakeCaller<'hubLicenseReleases'>(() => Promise.resolve({ releases: [], problem: 'There is nothing to install for this license yet.' })),
      installHubExtension: fakeCaller<'installHubExtension'>(() => Promise.resolve(LICENSE_VIEW)),
      restartHub: fakeCaller<'restartHub'>(() => Promise.resolve(LICENSE_VIEW)),
    },
    guide: {
      guideFacts: fakeCaller<'guideFacts'>(() => Promise.resolve(freshFacts())),
      // the card already put away, as on the mock hub: a fresh hub's Setup guide would otherwise open itself over every app test
      myGuide: fakeCaller<'myGuide'>(() => Promise.resolve({ promptDismissedAt: 1 })),
      setMyGuide: fakeCaller<'setMyGuide'>((progress) => Promise.resolve(progress ?? {})),
    },
    marketplace: {
      marketplaceSearch: fakeCaller<'marketplaceSearch'>(() => Promise.resolve({ listings: [], sources: [], problems: [] })),
      marketplaceDetails: fakeCaller<'marketplaceDetails'>(() => Promise.reject(new Error('no details in this test'))),
      marketplaceReview: fakeCaller<'marketplaceReview'>(() => Promise.reject(new Error('nothing to review in this test'))),
      marketplaceInstall: fakeCaller<'marketplaceInstall'>(() => Promise.reject(new Error('nothing to install in this test'))),
      systemReview: fakeCaller<'systemReview'>(() => Promise.reject(new Error('nothing to review in this test'))),
      goLive: fakeCaller<'goLive'>(({ hash }) => Promise.resolve({ stage: 'live' as const, hash })),
      installSystem: fakeCaller<'installSystem'>(() => Promise.reject(new Error('nothing to install in this test'))),
      upgradeSystem: fakeCaller<'upgradeSystem'>(() => Promise.reject(new Error('nothing to upgrade in this test'))),
    },
    https: {
      https: fakeCaller<'https'>(() => Promise.resolve(HTTPS_VIEW)),
      setHttps: fakeCaller<'setHttps'>(({ on }) => Promise.resolve({ ...HTTPS_VIEW, on, links: on ? HTTPS_VIEW.links : [], setBy: tokens().user.id, updatedAt: 1 })),
      createPhoneSignIn: fakeCaller<'createPhoneSignIn'>(() => Promise.resolve({ token: 'phone-token-1', expiresAt: Date.now() + 300_000 })),
    },
    chatgptPlan: {
      view: fakeCaller<'chatgptPlan'>(() => Promise.resolve({ offered: true, status: 'disconnected', models: [] })),
      start: fakeCaller<'startChatgptSignIn'>(() => Promise.resolve({ id: 's1', url: 'https://auth.openai.com/api/accounts/authorize' })),
      status: fakeCaller<'chatgptSignIn'>(() => Promise.resolve({ status: 'waiting' })),
      finish: fakeCaller<'finishChatgptSignIn'>(() => Promise.resolve({ status: 'connected' })),
      cancel: fakeCaller<'cancelChatgptSignIn'>(() => Promise.resolve({ ok: true })),
      disconnect: fakeCaller<'disconnectChatgptPlan'>(() => Promise.resolve({ ended: true })),
    },
    notifications: {
      list: fakeCaller<'notifications'>(() => Promise.resolve({ items: [] })),
      markRead: fakeCaller<'readNotifications'>(() => Promise.resolve()),
      pushKey: fakeCaller<'pushKey'>(() => Promise.resolve({ publicKey: 'BPub_key-1' })),
      subscribePush: fakeCaller<'subscribePush'>(() => Promise.resolve({ id: 'psh_1' })),
      noticeReply: fakeCaller<'noticeReply'>(({ notification }) => Promise.resolve({
        notification, title: 'Deploy waiting', body: 'Deploy 2.4?', chat: { session: SessionId.parse('ses_1'), title: 'Deploys' }, actions: [{ id: 'deploy', title: 'Deploy' }], reply: true,
      })),
      answerNotification: fakeCaller<'answerNotification'>(() => Promise.resolve({ session: SessionId.parse('ses_1'), message: MessageId.parse('msg_1') })),
      myNotifyMe: fakeCaller<'myNotifyMe'>(() => Promise.resolve({ value: { allow: 'on' }, hub: { enabled: true, device: true, answers: true } })),
      setMyNotifyMe: fakeCaller<'setMyNotifyMe'>(({ value }) => Promise.resolve({ value, hub: { enabled: true, device: true, answers: true } })),
      notifyMeSettings: fakeCaller<'notifyMeSettings'>(() => Promise.resolve({ value: NOTIFY_ME_DEFAULT })),
      setNotifyMeSettings: fakeCaller<'setNotifyMeSettings'>(({ value }) => Promise.resolve({ value })),
    },
  };
}

/** A user-event channel a test pushes events into. */
export function fakeUserEvents(): { subscribe: (listener: (event: UserEvent) => void) => () => void; push(event: UserEvent): void; readonly listeners: number } {
  const listeners = new Set<(event: UserEvent) => void>();
  return {
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    push: (event) => { for (const listener of listeners) { listener(event); } },
    get listeners() { return listeners.size; },
  };
}

/** A browser's push side, as a test sets it up: what it supports, what the person answers, its subscription. */
export function fakePush(options: { supported?: boolean; answer?: NotificationPermission } = {}): PushPlatform & { permissionNow: NotificationPermission; subscription: PushKeys | undefined } {
  const state: { permissionNow: NotificationPermission; subscription: PushKeys | undefined } = { permissionNow: 'default', subscription: undefined };
  const platform = {
    ...state,
    supported: () => options.supported ?? true,
    permission: () => platform.permissionNow,
    current: () => Promise.resolve(platform.subscription),
    subscribe: (publicKey: string) => {
      platform.permissionNow = options.answer ?? 'granted';
      platform.subscription = platform.permissionNow === 'granted' ? { endpoint: `https://push.example/${publicKey}`, keys: { p256dh: 'p', auth: 'a' } } : undefined;
      return Promise.resolve(platform.subscription);
    },
    unsubscribe: () => { platform.subscription = undefined; return Promise.resolve(); },
  };
  return platform;
}

/** What the fake hub says about its updates: up to date, nothing in progress. */
export const UPDATES_VIEW = {
  version: '1.0.0', settings: { check: true, autoInstall: false, channel: 'stable' as const, when: 'idle' as const, quietHours: { start: '02:00', end: '05:00' }, dataChanges: 'ask' as const }, install: { ok: true }, asks: [], actions: [], history: [], activity: [],
};

/** What the fake hub says about its backups: none made yet. */
export const BACKUPS_VIEW = { folder: '/data/backups', keep: 5, backups: [], databaseExternal: false };

/** What the fake hub says about its license: none entered, nothing installed. */
export const LICENSE_VIEW: HubLicenseView = { fromSettings: false, running: [], installed: [], restartNeeded: false, canRestart: true, revocationsOn: true, version: '1.0.0' };

/** What the fake hub says about its https: on, its own authority, two addresses. */
export const HTTPS_VIEW: HttpsView = {
  on: true, source: 'own', host: 'studio', fingerprint: 'AB:CD', authorityName: 'Hub authority on studio', links: ['https://192.168.1.20:4300/', 'https://100.64.0.10:4300/'],
};

/** A browser's install side, as a test sets it up: secure or not, an iPhone or not, installed or not, and its prompt. */
export function fakeInstall(options: { secure?: boolean; ios?: boolean; standalone?: boolean } = {}) {
  const prompts = new Set<(prompt: InstallPrompt) => void>();
  const changes = new Set<() => void>();
  const state: { standalone: boolean; prompted: number; answer: 'accepted' | 'dismissed' } = { standalone: options.standalone ?? false, prompted: 0, answer: 'accepted' };
  const platform = {
    state,
    standalone: () => state.standalone,
    secure: () => options.secure ?? true,
    ios: () => options.ios ?? false,
    onPrompt: (listener: (prompt: InstallPrompt) => void) => { prompts.add(listener); return () => { prompts.delete(listener); }; },
    onChange: (listener: () => void) => { changes.add(listener); return () => { changes.delete(listener); }; },
    /** The browser offers its prompt. */
    offer: () => {
      const prompt: InstallPrompt = { prompt: () => { state.prompted++; return Promise.resolve(); }, get userChoice() { return Promise.resolve({ outcome: state.answer }); } };
      for (const listener of prompts) { listener(prompt); }
    },
    /** The app was installed and now runs standalone. */
    installed: () => { state.standalone = true; for (const listener of changes) { listener(); } },
  } satisfies InstallPlatform & Record<string, unknown>;
  return platform;
}

/**
 * The system pages store on a fake list. Its hub client is a real one that is never called (its socket opens on the first
 * call), for pages that only pass it along.
 */
export function fakePages(list: readonly SystemPageView[] = [], events = fakeUserEvents()) {
  const answer = { list: [...list] };
  const systemPages = fakeCaller<'systemPages'>(() => Promise.resolve(answer.list));
  const pages = new SystemPagesStore({ api: { systemPages }, events: events.subscribe, hub: createHub({ origin: 'http://hub.test', token: () => '' }).hub });
  return { pages, systemPages, events, answer };
}

/** Every store, built on fakes. `signedIn` starts the session signed in. */
export function fakeStores(options: { signedIn?: boolean; api?: ReturnType<typeof fakeApi>; admin?: ReturnType<typeof fakeAdmin>; pages?: readonly SystemPageView[]; install?: InstallPlatform; context?: ReturnType<typeof fakeContext>; sources?: ReturnType<typeof fakeSources>; member?: boolean } = {}) {
  const store = memoryStore();
  const api = options.api ?? fakeApi();
  const events = fakeUserEvents();
  const connection = fakeConnection();
  const session = new SessionStore(store);
  if (options.signedIn === true) { session.keep(options.member === true ? tokens({ user: { ...tokens().user, role: 'member' } }) : tokens()); }
  const chat = fakeChat();
  const admin = options.admin ?? fakeAdmin();
  const resources = fakeResources();
  const context = options.context ?? fakeContext();
  const insight = fakeInsight();
  const sources = options.sources ?? fakeSources();
  const fns = fakeFnsApi();
  const data = fakeDataApi();
  const vault = fakeVaultApi();
  const pages = fakePages(options.pages ?? [], events);
  const stores: Stores = {
    session,
    identity: new IdentityStore(api.identity, events.subscribe, store),
    outsideImages: new OutsideImagesStore(api.outsideImages),
    spending: new SpendingStore(api.spending),
    modelVisibility: new ModelVisibilityStore(api.modelVisibility),
    limits: new LimitsStore(api.limits),
    keeper: new SessionKeeper(api.auth, session),
    theme: new ThemeStore({ store, media: fakeMedia().media, root: document.documentElement }),
    layout: new LayoutStore(store),
    toasts: new Toasts(),
    inbox: new InboxStore(api.notifications, events.subscribe),
    connection: new ConnectionStore(connection),
    chat: chat.chat,
    admin: admin.admin,
    signInForm: () => new SignInForm(api.auth, session),
    account: new AccountStore(api.auth),
    resources: resources.resources,
    context: context.context,
    contextInsight: insight.insight,
    sources: sources.sources,
    fns: new FnInfoStore(fns, events.subscribe),
    fnNotices: new FnNotices(fns),
    modelNames: new ModelNamesStore(fns),
    llmFns: new LlmFnsStore(fns),
    graph: () => new GraphStore(fakeGraphApi()),
    runPage: () => new RunPageStore(chat.api),
    runControls: new RunControlsStore(chat.api),
    data: new DataStore(data),
    vault: new VaultStore(vault),
    pages: pages.pages,
    itemVersions: (query) => data.itemVersions.call(query),
    logs: new ClientLogs({ send: fakeCaller<'clientLogs'>(() => Promise.resolve({ uri: 'hub://logs/test.jsonl', written: 1 })), signedIn: () => false, page: () => '/' }),
    push: new PushStore(api.notifications, fakePush(), () => 'Test browser'),
    notices: new NoticesStore(api.notifications),
    chatgptPlan: new ChatGPTPlanStore(api.chatgptPlan),
    install: new InstallStore(options.install ?? fakeInstall()),
    https: new HttpsStore(api.https),
    updates: new UpdatesStore(api.updates),
    backups: new BackupsStore(api.backups),
    license: new LicenseStore(api.license),
    marketplace: new MarketplaceStore(api.marketplace),
    guide: new GuideStore(api.guide, () => session.user.value?.role === 'admin'),
  };
  return { stores, api, events, connection, store, chat, admin, resources, context, insight, sources, fns, data, pages, vault };
}

/**
 * A registry reporting the capabilities of a hub an extension opened up to several people (`people.manage`,
 * `groups.manage`, `sharing.people`), to provide as `EXTENSIONS` where a component shows what only they turn on.
 */
export function severalPeopleExtensions(): Extensions {
  const extensions = new Extensions();
  extensions.report(new CapabilitySet([...PERSONAL_CAPABILITIES, 'people.manage', 'groups.manage', 'sharing.people'], 25), []);
  return extensions;
}

/** A plugin that provides an extensions registry (`EXTENSIONS`) to what a test mounts. */
export function providingExtensions(extensions: Extensions): Plugin {
  return { install: (app) => { app.provide(EXTENSIONS, extensions); } };
}
