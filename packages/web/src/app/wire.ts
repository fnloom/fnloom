/**
 * The composition root: the one hub client, its callers and every store, built for a browser window. Nothing else
 * makes a client; stores get only the callers they use.
 */
import { HttpMcpProbe } from '../admin/probe.ts';
import { AdminStore } from '../admin/state/admin.ts';
import { createApi } from '../api/index.ts';
import { XhrFileSender } from '../chat/api.ts';
import { watch } from 'vue';
import { setPersonFormats } from '../ui/place.ts';
import { browserClient, browserPlace, ChatStore } from '../chat/state/chat.ts';
import { browserSpeech, MediaRecorderSource, MicrophonePcm } from '../chat/state/voice.ts';
import { createHub } from '../api/client.ts';
import { browserMovingWindow } from '../updates/moving.ts';
import { withTraffic } from '../api/traffic.ts';
import { socketStartup, withStartupRetry } from '../api/fresh-token.ts';
import { ClientLogs, clientLogsCaller } from '../state/client-logs.ts';
import { BrowserLock, SessionKeeper, SignInForm } from '../state/auth.ts';
import { AccountStore, warnClock } from '../state/account.ts';
import { ConnectionStore, PING_TIMEOUT } from '../state/connection.ts';
import { InboxStore } from '../state/inbox.ts';
import { LayoutStore } from '../state/layout.ts';
import { BrowserPush, PushStore, SERVICE_WORKERS } from '../state/push.ts';
import { ChatGPTPlanStore } from '../state/chatgpt-plan.ts';
import { NoticesStore } from '../state/notices.ts';
import { HttpsStore } from '../state/https.ts';
import { UpdatesStore } from '../state/updates.ts';
import { BackupsStore } from '../state/backups.ts';
import { LicenseStore } from '../state/license.ts';
import { MarketplaceStore } from '../admin/state/marketplace.ts';
import { BrowserInstall, InstallStore } from '../state/install.ts';
import { windowStorageChanges } from '../state/persisted.ts';
import { cookieMark, SessionStore } from '../state/session.ts';
import { ResourcesStore } from '../resources/state/resources.ts';
import { ContextStore } from '../context/state/context.ts';
import { ContextInsightStore } from '../context/state/insight.ts';
import { SourcesStore } from '../context/sources/state/sources.ts';
import { FnInfoStore } from '../fns/state/fn-info.ts';
import { FnNotices } from '../fns/state/fn-notices.ts';
import { ModelNamesStore } from '../fns/state/model-names.ts';
import { LlmFnsStore } from '../fns/state/llm-fns.ts';
import { IdentityStore } from '../state/identity.ts';
import { SpendingStore } from '../state/spending.ts';
import { ModelVisibilityStore } from '../state/model-visibility.ts';
import { OutsideImagesStore } from '../state/outside-images.ts';
import { GuideStore } from '../guide/state/guide.ts';
import { LimitsStore } from '../state/limits.ts';
import { GraphStore } from '../graph/state/graph.ts';
import { RunPageStore } from '../runs/store.ts';
import { RunControlsStore } from '../runs/controls.ts';
import { DataStore } from '../data/state/data.ts';
import { VaultStore } from '../vault/state.ts';
import { SystemPagesStore } from '../system-pages/store.ts';
import type { Stores } from '../state/stores.ts';
import type { RendererHub } from '../chat/state/renderers.ts';

/** The stores that fetch again after a reconnect. */
export type ResyncStores = Pick<Stores, 'session' | 'connection' | 'inbox' | 'chat' | 'admin' | 'pages'>;

/**
 * Register the hub's own result renderers (a plan's card) with the chat's renderers. They carry the hub's contract
 * (every hub fn's prompts and types), so they load just after the first page; lookups made before run again.
 */
export async function loadHubRenderers(renderers: Pick<RendererHub, 'runtime' | 'version'>): Promise<void> {
  const { HUB_CLIENT } = await import('../chat/state/hub-client.ts');
  renderers.runtime.register(HUB_CLIENT);
  renderers.version.value++;
}

/**
 * Fetch again whatever may have changed while the hub was unreachable (events sent meanwhile are lost): the inbox,
 * the chat (its list and the open thread: messages, runs and what waits on the person), the live systems' pages (a
 * system may have come or gone meanwhile), and the systems list once an admin page has loaded it. Returns the function that stops.
 */
export function resyncOnReconnect(stores: ResyncStores): () => void {
  return stores.connection.onReconnect(() => {
    if (!stores.session.signedIn.value) { return; }
    void stores.inbox.refresh();
    void stores.chat.refresh();
    void stores.pages.refresh();
    if (stores.admin.systems.list.value.value !== undefined) { void stores.admin.systems.load(true); }
  });
}
import { ThemeStore } from '../state/theme.ts';
import { Toasts } from '../state/toasts.ts';

/** Build the app's stores for `win`. */
export function createStores(win: Window): Stores {
  const session = new SessionStore(win.localStorage, Date.now, windowStorageChanges(win), cookieMark(win.document));
  // a hub that moves (a rolling update) closes the socket saying so: reconnect at once, and reload when it must
  let reconnect = (): void => undefined;
  const moving = browserMovingWindow(win, () => { reconnect(); });
  const { hub: plain, socket, tokenless } = createHub({
    origin: win.location.origin, token: () => session.accessToken.value, unauthorized: () => keeper.recover(), onMoving: (where) => { moving.moved(where); },
    // a token that expired while the app was closed (or the tab slept) is refreshed before the socket connects with it
    beforeConnect: () => (keeper.due() ? keeper.fresh() : undefined),
  });
  reconnect = () => { socket.reconnect(); };
  // the logs go out through the plain client, so sending them is never itself traffic
  const logs = new ClientLogs({ send: clientLogsCaller(plain), signedIn: () => session.signedIn.value, page: () => win.location.pathname });
  logs.watch(win);
  // while the app starts, a call the socket never carried is tried once more after a refresh attempt
  const hub = withTraffic(withStartupRetry(plain, socketStartup(socket, () => keeper.fresh())), (call) => { logs.traffic(call); });
  const api = createApi(hub, () => session.user.value?.id, withTraffic(tokenless, (call) => { logs.traffic(call); }));
  const keeper = new SessionKeeper(api.auth, session, Date.now, new BrowserLock(win.navigator));
  // the banner: the socket, the browser's online and offline events, the page's visibility, and a ping to the hub
  const connection = new ConnectionStore(api.connection, {
    store: win.localStorage, reconnect: () => { socket.reconnect(); },
    ping: () => win.fetch(`${win.location.origin}/api/ping`, { cache: 'no-store', signal: AbortSignal.timeout(PING_TIMEOUT) }).then((res) => res.ok, () => false),
  });
  const inbox = new InboxStore(api.notifications, api.userEvents);
  const chat = new ChatStore({
    api: api.chat, userEvents: api.userEvents, sessionEvents: api.sessionEvents, store: win.localStorage, sender: new XhrFileSender(),
    clock: Date.now, client: () => browserClient(), me: () => session.user.value?.id,
    recorder: () => (MediaRecorderSource.available() ? new MediaRecorderSource() : undefined),
    speech: () => browserSpeech(win),
    pcm: () => (MicrophonePcm.available() ? new MicrophonePcm() : undefined),
    renderers: { share: async () => { (await import('../chat/shared.ts')).shareChatModules(); } },
  });
  const admin = new AdminStore({
    api: api.admin, chat: api.chat, userEvents: api.userEvents, systemLogs: api.systemLogs, sender: new XhrFileSender(),
    probe: new HttpMcpProbe((url, init) => win.fetch(url, init)),
  });
  const runtime = chat.renderers.runtime;
  // the hub's own result renderers: a plan's card (`hub/plan`, and the card of planning deeper)
  void loadHubRenderers(chat.renderers);
  const resources = new ResourcesStore({
    api: api.resources, events: api.resourceEvents, sender: new XhrFileSender(), fetch: (url, init) => win.fetch(url, init),
    systems: { viewers: (format) => runtime.resourceViewers(format), client: (system) => runtime.systemClient(system), version: chat.renderers.version },
    prepare: () => chat.prepareRenderers(),
  });
  const pages = new SystemPagesStore({ api: api.pages, events: api.userEvents, hub });
  resyncOnReconnect({ session, connection, inbox, chat, admin, pages });
  // the hub keeps this browser's time zone for the person's schedules and background work (unless they set theirs)
  const account = new AccountStore(api.auth, session);
  const toasts = new Toasts();
  watch(() => session.user.value?.id, (id) => { if (id !== undefined) { void account.reportDevice(browserPlace()); void warnClock(account, toasts); } }, { immediate: true });
  // every date and time the app shows is in the person's zone and clock when they set theirs by hand
  watch(() => session.user.value, (user) => { setPersonFormats(user); }, { immediate: true });
  return {
    session,
    identity: new IdentityStore(api.identity, api.userEvents, win.localStorage),
    outsideImages: new OutsideImagesStore(api.outsideImages),
    spending: new SpendingStore(api.spending),
    modelVisibility: new ModelVisibilityStore(api.modelVisibility),
    limits: new LimitsStore(api.limits),
    keeper,
    theme: new ThemeStore({ store: win.localStorage, media: (query) => win.matchMedia(query), root: win.document.documentElement }),
    layout: new LayoutStore(win.localStorage),
    toasts,
    inbox,
    connection,
    chat,
    admin,
    signInForm: () => new SignInForm(api.auth, session, win.localStorage),
    account,
    resources,
    context: new ContextStore({ api: api.context, events: api.contextEvents }),
    contextInsight: new ContextInsightStore({ api: api.insight, events: api.traceEvents }),
    sources: new SourcesStore({ api: api.sources, events: api.sourceEvents, sender: new XhrFileSender(), signIn: api.chat }),
    fns: new FnInfoStore(api.fns, api.userEvents),
    fnNotices: new FnNotices(api.fns),
    modelNames: new ModelNamesStore(api.fns),
    llmFns: new LlmFnsStore(api.fns),
    graph: () => new GraphStore(api.graph),
    runPage: () => new RunPageStore(api.chat),
    runControls: new RunControlsStore(api.chat),
    data: new DataStore(api.data),
    vault: new VaultStore(api.vault),
    pages,
    itemVersions: (query) => api.data.itemVersions.call(query),
    logs,
    push: new PushStore(api.notifications, new BrowserPush(win, import.meta.env.DEV ? SERVICE_WORKERS.source : SERVICE_WORKERS.built), () => win.navigator.userAgent),
    notices: new NoticesStore(api.notifications),
    chatgptPlan: new ChatGPTPlanStore(api.chatgptPlan),
    install: new InstallStore(new BrowserInstall(win)),
    https: new HttpsStore(api.https),
    updates: new UpdatesStore(api.updates),
    backups: new BackupsStore(api.backups),
    license: new LicenseStore(api.license),
    marketplace: new MarketplaceStore(api.marketplace),
    guide: new GuideStore(api.guide, () => session.user.value?.role === 'admin'),
  };
}
