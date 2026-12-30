/**
 * The chat's root store: the session list, the capabilities, the inspectors, collapsed cards and system renderers,
 * and a thread, composer and draft suggestions per session (made on first open and kept for the last few sessions,
 * so switching back is instant and drafts stay). `app/wire.ts` builds it from the real callers; tests build it from
 * fakes. Pages reach it through `useStores().chat`.
 */
import { AccessStore } from '../../state/access.ts';
import { ConnectionsStore } from '../../connect/store.ts';
import { PickerStore } from '../../state/pickers.ts';
import type { ListValuesCaller } from '../../state/query.ts';
import { SessionId, type ActorId, type BranchKeep, type ChatMessage, type ClientInfo, type CompareVariantInput, type ContentRef, type MessageId, type RunId, type TurnId } from '@fnloom/core';
import { branchChat, branchEdit, branchRetry, type BranchDeps, type Branched } from './branch.ts';
import type { Outcome } from '../../state/loaded.ts';
import { ref, shallowRef } from 'vue';
import type { UserEvents } from '../../api/notifications.ts';
import type { KeyValueStore } from '../../state/persisted.ts';
import type { ChatApi, FileSender, SessionEvents } from '../api.ts';
import { ApprovalDesk } from './approvals.ts';
import { CapabilitiesStore } from './capabilities.ts';
import { TypeLibrary } from '../../gin/types.ts';
import { CollapseStore } from './collapse.ts';
import { ChatPolicyAdminStore, ViewPrefsStore } from './view-prefs.ts';
import { CompareStore, sendCompare } from './compare.ts';
import { ComposerStore } from './composer.ts';
import { Inspector } from './inspect.ts';
import { MentionCards } from './mentions.ts';
import { RendererHub, type RendererDeps } from './renderers.ts';
import { SessionListStore } from './sessions.ts';
import type { RetryPolicy } from '../../state/retry.ts';
import { SelectionPreview } from './preview.ts';
import { DraftSuggestions } from './suggest.ts';
import { DraftCostWarning } from './request-cost.ts';
import { THREAD_SETTINGS, ThreadStore, type PageLooking, type ThreadSettings } from './thread.ts';
import { sendFile, UploadQueue, type MarkedCopier, type Previews } from './uploads.ts';
import { VisualHost } from './visuals.ts';
import { RecordedDictation, SpeechDictation, StreamedDictation, VoiceStore, type DictationEngines, type PcmSource, type Recorder, type SpeechRecognizerFactory } from './voice.ts';
import { CompactionSettingsStore } from './compaction-settings.ts';
import { ChatTransferStore, type Downloads } from './transfer.ts';
import { saveBlob, saveUrl } from '../../components/visuals/export.ts';

/** What the chat is built from. */
export interface ChatDeps {
  readonly api: ChatApi;
  readonly userEvents: UserEvents;
  readonly sessionEvents: SessionEvents;
  readonly store: KeyValueStore;
  readonly sender: FileSender;
  readonly clock: () => number;
  readonly client: () => ClientInfo;
  readonly me: () => ActorId | undefined;
  /** A microphone, when this browser can record (the `model` dictation engine). */
  readonly recorder: () => Recorder | undefined;
  /** The browser's speech recognition, when it has one (the `browser` dictation engine). */
  readonly speech?: () => SpeechRecognizerFactory | undefined;
  /** The microphone as PCM, when this browser can stream it (the `model` engine, for a dictation model that streams). */
  readonly pcm?: () => PcmSource | undefined;
  readonly previews?: Previews;
  /** Make a marked picture's marked copy (the browser's canvas, unless a test passes one). */
  readonly copier?: MarkedCopier;
  readonly renderers?: Pick<RendererDeps, 'load' | 'share'>;
  readonly thread?: ThreadSettings;
  /** How a thread retries its catch-up after a reconnect (default `RETRY`). */
  readonly retry?: RetryPolicy;
  /** Whether the person can see the page (default the browser's page visibility): a thread catches up when it is back. */
  readonly looking?: PageLooking;
  /** Where exported chats go (default: the browser saves them as files). */
  readonly downloads?: Downloads;
}

/** How many sessions keep their thread in memory. */
export const THREADS_KEPT = 5;

/** The browser's time zone, locale, clock style, first day of the week and clock. */
export function browserClient(now: () => number = Date.now): ClientInfo {
  return { ...browserPlace(), now: now() };
}

/** The browser's time zone and how it reads dates: what the hub keeps for the person (`setPlace`). */
export function browserPlace(locale: string = navigator.language): Omit<ClientInfo, 'now'> {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const hourCycle = hourCycleOf(locale);
  const weekStart = weekStartOf(locale);
  return { timeZone, locale, ...(hourCycle === undefined ? {} : { hourCycle }), ...(weekStart === undefined ? {} : { weekStart }) };
}

/** Whether a locale reads 12-hour or 24-hour clocks (`h11` counts as 12-hour, `h24` as 24-hour). */
export function hourCycleOf(locale: string): 'h12' | 'h23' | undefined {
  try {
    const cycle = new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hourCycle;
    return cycle === undefined ? undefined : cycle === 'h12' || cycle === 'h11' ? 'h12' : 'h23';
  } catch {
    return undefined;
  }
}

/** A locale's first day of the week, 1 Monday … 7 Sunday; undefined where the browser can't tell. */
export function weekStartOf(locale: string): number | undefined {
  try {
    // `getWeekInfo()` in newer browsers, the `weekInfo` getter in older ones; neither in some
    const info: object = new Intl.Locale(locale);
    const week: unknown = 'getWeekInfo' in info && typeof info.getWeekInfo === 'function' ? info.getWeekInfo.call(info) : 'weekInfo' in info ? info.weekInfo : undefined;
    const firstDay = typeof week === 'object' && week !== null && 'firstDay' in week ? week.firstDay : undefined;
    return typeof firstDay === 'number' && firstDay >= 1 && firstDay <= 7 ? firstDay : undefined;
  } catch {
    return undefined;
  }
}

/** Everything the chat keeps. */
export class ChatStore {
  /** A list field's values in the data, for every search box's suggestions. */
  readonly listValues: ListValuesCaller;
  /** Every picker's source (fns, context, systems, people, models, resources, types). */
  readonly pickers: PickerStore;
  /** Visibility: whether the hub has more than one person, and who may use a thing. */
  readonly access: AccessStore;
  /** The per-person systems' pages (a calendar each person connects), for the nav and the connect page. */
  readonly connections: ConnectionsStore;
  readonly sessions: SessionListStore;
  readonly capabilities: CapabilitiesStore;
  readonly inspector: Inspector;
  /** The named gin types forms need, fetched from the hub as they come up. */
  readonly types: TypeLibrary;
  readonly collapse: CollapseStore;
  /** The person's chat view preferences (cards' kinds, diffs, reasoning), kept on the hub. */
  readonly viewPrefs: ViewPrefsStore;
  /** Admin › Chat settings: the chat settings policy as admins set it. */
  readonly chatPolicy: ChatPolicyAdminStore;
  readonly renderers: RendererHub;
  readonly mentions: MentionCards;
  /** The query visuals result views draw with, and the one picked per message. */
  readonly visuals: VisualHost;
  /** Approvals answered outside a chat (the inbox). */
  readonly approvals: ApprovalDesk;
  /** The hub's callers for the person's own runs outside any chat (`PersonRuns`: a system page's `host.runs`), and undoing one's turn. */
  readonly runs: Pick<ChatApi, 'startRun' | 'run' | 'undoTurn'>;
  /** Your own compaction settings and the admin's defaults (Settings). */
  readonly compactionSettings: CompactionSettingsStore;
  /** Exporting chats and importing other apps' (Export chat, Settings › Account). */
  readonly transfer: ChatTransferStore;
  /** Chat titles read for ids the list doesn't hold (a search pill's session), by id. */
  readonly #titles = shallowRef<ReadonlyMap<string, string>>(new Map());
  /** The ids already asked for (not reactive: asking happens while a view reads a title). */
  readonly #askedTitles = new Set<string>();
  /** The session shown now. */
  readonly current = ref<SessionId | undefined>(undefined);
  readonly #deps: ChatDeps;
  readonly #threads = new Map<SessionId, ThreadStore>();
  readonly #composers = new Map<SessionId, ComposerStore>();
  readonly #suggestions = new Map<SessionId, DraftSuggestions>();
  readonly #costWarnings = new Map<SessionId, DraftCostWarning>();
  readonly #previews = new Map<SessionId, SelectionPreview>();
  #voice: VoiceStore | null | undefined;
  /** Stops listening for approvals answered anywhere. */
  #stopApprovals: (() => void) | undefined;

  constructor(deps: ChatDeps) {
    this.#deps = deps;
    this.runs = deps.api;
    this.listValues = deps.api.listValues;
    this.pickers = new PickerStore(deps.api);
    this.access = new AccessStore(deps.api);
    this.connections = new ConnectionsStore(deps.api);
    this.sessions = new SessionListStore(deps.api, deps.userEvents);
    this.capabilities = new CapabilitiesStore(deps.api, deps.userEvents);
    this.inspector = new Inspector(deps.api);
    this.compactionSettings = new CompactionSettingsStore(deps.api);
    this.transfer = new ChatTransferStore({
      api: deps.api, sender: deps.sender, downloads: deps.downloads ?? { save: saveBlob, open: saveUrl },
      imported: () => { void this.sessions.load(); },
    });
    this.types = new TypeLibrary((names) => deps.api.types.call({ names: [...names] }));
    this.viewPrefs = new ViewPrefsStore(deps.api, deps.store);
    this.chatPolicy = new ChatPolicyAdminStore(deps.api);
    this.collapse = new CollapseStore(this.viewPrefs);
    this.mentions = new MentionCards(deps.api);
    this.renderers = new RendererHub({
      thread: () => (this.current.value === undefined ? undefined : this.#threads.get(this.current.value)),
      online: (system) => this.capabilities.online(system),
      ...deps.renderers,
    });
    this.visuals = new VisualHost({ api: deps.api, renderers: this.renderers, prepare: () => this.prepareRenderers() });
    this.approvals = new ApprovalDesk(deps.api);
  }

  /**
   * Listen to the user channel for list and capability changes, and for approvals answered anywhere: every open chat
   * and the inbox show the same status at once (Phase 1 item 3).
   */
  start(): void {
    this.sessions.start();
    this.capabilities.start();
    this.#stopApprovals?.();
    this.#stopApprovals = this.#deps.userEvents((event) => {
      if (event.type !== 'approval') { return; }
      for (const thread of this.#threads.values()) { thread.heardApproval(event.approval); }
      this.approvals.heard(event.approval);
    });
    void this.viewPrefs.load();
  }

  stop(): void {
    this.#stopApprovals?.();
    this.#stopApprovals = undefined;
    this.sessions.stop();
    this.capabilities.stop();
    for (const thread of this.#threads.values()) { thread.close(); }
  }

  /**
   * A chat's title by its id, for showing an id a person can't read (a search pill's session): from the list when it
   * holds the chat, else asked of the hub once and filled in when it answers. Undefined while unknown or untitled.
   */
  titleOf(id: string): string | undefined {
    const listed = this.sessions.items.value.find((s) => s.id === id);
    if (listed !== undefined) { return listed.title === '' ? undefined : listed.title; }
    const known = this.#titles.value.get(id);
    if (known !== undefined) { return known === '' ? undefined : known; }
    const parsed = SessionId.safeParse(id);
    if (!parsed.success || this.#askedTitles.has(id)) { return undefined; }
    this.#askedTitles.add(id);
    this.#deps.api.session.call({ session: parsed.data }).then(
      (session) => { this.#titles.value = new Map([...this.#titles.value, [id, session.title]]); },
      () => undefined,
    );
    return undefined;
  }

  /** A session's thread, made on first use. The oldest beyond `THREADS_KEPT` are let go. */
  thread(id: SessionId): ThreadStore {
    const known = this.#threads.get(id);
    if (known !== undefined) {
      this.#threads.delete(id);
      this.#threads.set(id, known);
      return known;
    }
    const thread = new ThreadStore(id, {
      api: this.#deps.api, events: this.#deps.sessionEvents, clock: this.#deps.clock, client: this.#deps.client, me: this.#deps.me,
      changed: (summary) => { this.sessions.remember(summary); },
      ...(this.#deps.retry === undefined ? {} : { retry: this.#deps.retry }),
      ...(this.#deps.looking === undefined ? {} : { looking: this.#deps.looking }),
    }, this.#deps.thread ?? THREAD_SETTINGS);
    this.#threads.set(id, thread);
    for (const [old, stale] of this.#threads) {
      if (this.#threads.size <= THREADS_KEPT) { break; }
      if (old === id || old === this.current.value) { continue; }
      stale.close();
      this.#threads.delete(old);
    }
    return thread;
  }

  /** The chat a run belongs to, if any (a notification about a run leads there). */
  async sessionOfRun(run: RunId): Promise<SessionId | undefined> {
    return (await this.#deps.api.run.call({ run })).session;
  }

  /** A session's composer (its draft is saved per session). */
  composer(id: SessionId): ComposerStore {
    const known = this.#composers.get(id);
    if (known !== undefined) { return known; }
    const composer = new ComposerStore({
      session: id, store: this.#deps.store, api: this.#deps.api,
      capabilities: () => this.capabilities.value.value,
      uploads: new UploadQueue(this.#deps.api, this.#deps.sender, this.#deps.previews, this.#deps.copier),
    });
    this.#composers.set(id, composer);
    return composer;
  }

  /** A session's suggestions while writing. */
  suggestions(id: SessionId): DraftSuggestions {
    const known = this.#suggestions.get(id);
    if (known !== undefined) { return known; }
    const made = new DraftSuggestions(this.#deps.api, id);
    this.#suggestions.set(id, made);
    return made;
  }

  /** A session's request cost warning while writing (the admin's threshold). */
  costWarning(id: SessionId): DraftCostWarning {
    const known = this.#costWarnings.get(id);
    if (known !== undefined) { return known; }
    const made = new DraftCostWarning(this.#deps.api, id, this.#deps.clock);
    this.#costWarnings.set(id, made);
    return made;
  }

  /** A session's dry run of its contextor ("what would this message get?"). */
  preview(id: SessionId): SelectionPreview {
    const known = this.#previews.get(id);
    if (known !== undefined) { return known; }
    const made = new SelectionPreview(this.#deps.api, id);
    this.#previews.set(id, made);
    return made;
  }

  /** A/B compare: send a session's draft answered by `variants`; the compared turn, to open. */
  startCompare(id: SessionId, variants: readonly CompareVariantInput[]): Promise<Outcome<TurnId>> {
    return sendCompare(this.#deps.api, this.thread(id), this.composer(id), variants, this.#deps.client());
  }

  /** How this store branches chats (`branch.ts`): the new chat joins the list at once. */
  get branching(): BranchDeps {
    return { api: this.#deps.api, client: this.#deps.client, remember: (summary) => { this.sessions.remember(summary); } };
  }

  /** "Branch from here": a new chat with a session's history up to a message (`through` its turn, or `before` it). */
  branch(id: SessionId, message: MessageId, keep: BranchKeep = 'through'): Promise<Outcome<Branched>> {
    return branchChat(this.branching, id, message, { keep });
  }

  /** Send a session's edit in a new branch, made from before the edited message's turn. */
  branchEdit(id: SessionId, original: Pick<ChatMessage, 'replyAll'> | undefined): Promise<Outcome<Branched>> {
    return branchEdit(this.branching, this.composer(id), id, original);
  }

  /** Retry a session's turn in a new branch: its message sent again there, the turn kept where it is. */
  branchRetry(id: SessionId, message: Pick<ChatMessage, 'id' | 'parts' | 'replyAll'>): Promise<Outcome<Branched>> {
    return branchRetry(this.branching, id, message);
  }

  /** A compared turn of a session, to open and follow while it is shown. */
  compare(session: SessionId, turn: TurnId): CompareStore {
    return new CompareStore({ api: this.#deps.api, events: this.#deps.sessionEvents }, session, turn);
  }

  /** Dictation, when this browser can record or recognise speech. */
  voice(): VoiceStore | undefined {
    if (this.#voice === undefined) {
      const recorder = this.#deps.recorder();
      const speech = this.#deps.speech?.();
      const pcm = this.#deps.pcm?.();
      const { dictate } = this.#deps.api;
      const engines: DictationEngines = {
        ...(pcm === undefined ? {} : { stream: new StreamedDictation(pcm, (stream, signal) => dictate.call(undefined, { stream, signal })) }),
        ...(recorder === undefined ? {} : { model: new RecordedDictation(recorder, (clip) => this.#uploadClip(clip), this.#deps.api) }),
        ...(speech === undefined ? {} : { browser: new SpeechDictation(speech) }),
      };
      this.#voice = Object.keys(engines).length === 0 ? null : new VoiceStore(engines, this.#deps.clock);
    }
    return this.#voice ?? undefined;
  }

  /** Show a session: listen to it, load it, and read its capabilities. The one shown before stops listening. */
  async open(id: SessionId): Promise<ThreadStore> {
    const previous = this.current.value;
    if (previous !== undefined && previous !== id) { this.#threads.get(previous)?.close(); }
    this.current.value = id;
    const thread = this.thread(id);
    await Promise.all([thread.open(), this.#loadCapabilities(id)]);
    return thread;
  }

  /** Leave the open session (the list is shown). */
  leave(): void {
    const previous = this.current.value;
    if (previous !== undefined) { this.#threads.get(previous)?.close(); }
    this.current.value = undefined;
  }

  /** Fetch again after a reconnect: events sent while offline are lost. */
  async refresh(): Promise<void> {
    const current = this.current.value;
    await Promise.all([
      this.sessions.loaded.value ? this.sessions.load() : Promise.resolve(),
      this.#loadCapabilities(current),
      current === undefined ? Promise.resolve() : this.thread(current).refresh(),
    ]);
  }

  /** Load the systems' renderers outside a chat (the admin's resource viewer uses them), unless they are loaded. */
  async prepareRenderers(): Promise<void> {
    if (this.capabilities.value.value === undefined) { await this.#loadCapabilities(this.current.value); }
  }

  async #loadCapabilities(session: SessionId | undefined): Promise<void> {
    await this.capabilities.load(session);
    const caps = this.capabilities.value.value;
    if (caps !== undefined) { void this.renderers.sync(caps.clients); }
  }

  /** Upload bytes to the hub's content store (a picture the hub doesn't hold yet), giving their content ref. */
  uploadFile(blob: Blob, name: string): Promise<ContentRef> {
    return sendFile(this.#deps.api, this.#deps.sender, blob, name, () => undefined, new AbortController().signal);
  }

  #uploadClip(clip: Blob): Promise<ContentRef> {
    const extension = clip.type.includes('ogg') ? 'ogg' : clip.type.includes('mp4') ? 'm4a' : 'webm';
    return sendFile(this.#deps.api, this.#deps.sender, clip, `dictation.${extension}`, () => undefined, new AbortController().signal);
  }
}
