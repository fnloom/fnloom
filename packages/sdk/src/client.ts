/**
 * Client renderers: a system's Vue components for its fns, kinds, attachments, inputs, mention cards and resource
 * formats. Each component's props are a view typed by the contract and are reactive, so a running fn's renderer
 * updates as progress and the result come in. A system's client build keeps `vue` external, so renderers share the
 * chat's Vue. The chat UI provides the runtime behind `SystemClient` and `ResourceViewer`.
 */
import type { ApiClient } from '@ayepi/core/client';
import { ContributionDecl, type AccessInfo, type ApprovalId, type ApprovalPreview, type GinTypeDef, type Remember, type ContentRef, type Markup, type MarkKind, type DeliveryId, type DeliveryStatus, type FnError, type FormKind, type HubWebSpec, type Json, type MentionHover, type MessagePart, type QualifiedName, type ResourceStat, type ResourceUri, type ResultFacts, type ResultTable, type RunId, type RunStatus, type SectionKey, type SessionId, type ShareRule, type TypeDisplay, type UserView, type VisualBinding, type VisualShape } from '@fnloom/core';
import type { Component, InjectionKey, Ref } from 'vue';
import type { ActionDef, AttachmentDef, MentionDef, ValueOf } from './declare.ts';
import type {
  ApprovalProps, BadgeProps, BannerProps, ButtonProps, ComposerProps, ConversationProps, DialogProps, FnPillProps, FormProps, PopoverProps, PageFormat, PageInbox, PageNotify, PageRuns, PageRunsOptions, SelectProps, SkeletonProps,
  TextareaProps,
} from './page-parts.ts';
import type { FnDef, FnTypes, ProgressState, TypesOf, UntypedFn } from './fn.ts';
import type { GinType, Infer } from './gin.ts';
import type { AnyContract, ContractShape, SystemContract } from './system.ts';

/** A renderer is a Vue component whose props are P. */
export type Renderer<P> = Component<P>;

/** A message on its way: stored by the hub, delivered when the system is online. Its status is live. */
export interface Delivery<R> {
  /** The hub's id for it, once the hub has stored it. */
  readonly id: DeliveryId | undefined;
  readonly status: DeliveryStatus;
  /** Resolves when the system has handled it. */
  readonly result: Promise<R>;
}

/** The props of a fn renderer: the run's typed args, result and progress. */
export interface FnView<T extends FnTypes> {
  run: RunId;
  status: RunStatus;
  args: T['args'];
  result?: T['result'];
  error?: FnError;
  progress?: ProgressState<T['progress']>;
  /** The fn's session state fields, live. Change them through an action. */
  state: Readonly<Partial<T['state']>>;
  /** Submit the fn's form to the waiting run. Only fns that declare a `form` type have it. */
  submit: [T['form']] extends [never] ? undefined : (value: T['form']) => Delivery<void>;
}

/**
 * The props of a result renderer (`client({ results })`): a finished run's result, drawn where the app shows a run's
 * result (the chat's run card) instead of its default view, under the card's own line, status and cost. A fn renderer
 * draws a whole run as it goes; a result renderer draws only what it gave.
 */
export interface ResultView<T extends FnTypes> {
  run: RunId;
  /** The fn that ran (for a kind's renderer, one of the kind's fns). */
  fn: QualifiedName;
  args: T['args'];
  result: T['result'];
  /** The run's name as the app shows it ("Make widget"). */
  title: string;
}

/**
 * How an approval answered from a system's approval component came out: `approved` (the run goes ahead, with the
 * edited args when there were any), `denied`, or `asked-again`: the edited call needs a fresh look (it touches more
 * sensitive files, someone else decides it now, it binds something else or it can't be undone), so the hub raised a
 * fresh card, with `why`. A refused answer (edited args that don't fit, a policy that refuses the edited call) rejects
 * with the hub's words, and the card stays as it was.
 */
export type ApprovalOutcome =
  | { readonly status: 'approved' | 'denied' }
  | { readonly status: 'asked-again'; readonly why: string };

/** What a system's approval component answers with: approve (with the call's args changed, and how long to remember), or decline. */
export interface ApprovalAnswerOptions<A> {
  /** The call's args as the person changed them; the hub checks them again as a new call (`FnInput.editable`). */
  readonly args?: A;
  /** How long the answer lasts (default `once`); `once` whenever the args were changed or `rememberable` is false. */
  readonly remember?: Remember;
}

/**
 * The props of a system's approval component (`client({ approvals })`): one run of one of its fns waiting for the
 * person's approval, drawn inside the app's approval frame (which keeps the fn's name, who asks and how long it has
 * waited, and offers the app's own card instead). The component shows what the call would do its own way and answers
 * with `approve` or `decline`; with `editable` it may let the person change the args first (`approve({ args })`), which
 * the hub checks again as a new call before the run goes ahead.
 */
export interface ApprovalView<T extends FnTypes> {
  approval: ApprovalId;
  run: RunId;
  fn: QualifiedName;
  /** The call's args, as the caller (most often the model) sent them, decoded with the fn's types. */
  args: T['args'];
  /** What the hub's card would show: the system's preview, the sensitive files it touches, the chat mode's words. */
  preview: ApprovalPreview | undefined;
  /** The fn's declared args type (its gin definition), served with a card that may be edited; undefined otherwise. */
  argsType: GinTypeDef | undefined;
  /** Whether the person may change the args here (the fn allows it, and this card offers it). */
  editable: boolean;
  /** The top-level args the person may not change (`FnInput.editable`'s `lock`). */
  locked: readonly string[];
  /** Whether the answer may be remembered past this run (`approve({ remember })`). */
  rememberable: boolean;
  /** Whether the call can't be undone (the preview says so). */
  irreversible: boolean;
  /** The subagent whose call asks, by what it was asked to do; undefined for the chat's own call. */
  asker: string | undefined;
  /** Approve, optionally with the args changed. Rejects with the hub's words when it refuses the answer. */
  approve(options?: ApprovalAnswerOptions<T['args']>): Promise<ApprovalOutcome>;
  /** Decline, with a reason the caller hears. */
  decline(reason?: string): Promise<ApprovalOutcome>;
}

/** How a run the person sees ended: its output, or why it didn't finish (declined, refused, failed, stopped). */
export type RunOutcome = { readonly ok: true; readonly output: Json } | { readonly ok: false; readonly problem: string };

/**
 * What the open chat offers its renderers (`inject(CHAT_HOST)`): asking the agent, and waiting for a run (one a
 * renderer started with `system.run`) to end. Absent outside a chat.
 */
export interface ChatHost {
  /**
   * Ask the agent: send the request now (`send`), or put it in the composer for the person to finish. False when it
   * couldn't. The one way a renderer wakes the agent: a run it starts (`system.run`) never does.
   */
  ask(text: string, send: boolean): Promise<boolean>;
  /** Wait for a run in the chat to end, and give how; `waiting` is called once if it stops for the person's approval. */
  settled(run: RunId, waiting?: () => void): Promise<RunOutcome>;
  /** Go to a path in the app without reloading it (a system page: `systemPagePath('widgets', 'saved')`). */
  navigate(path: string): void;
  /**
   * Put a picture that is already in the hub (its content ref, or a hub resource) in this chat's composer as a ready
   * file, with no upload, optionally with marks (sent as the picture, a marked copy and a `<markup>` block the model
   * reads) and a note. False when it couldn't.
   */
  attach(picture: ContentRef | ResourceUri, options?: AttachOptions): Promise<boolean>;
  /**
   * Read a read fn's output as the person, outside the chat: no run shows in it and the agent isn't told, so a
   * renderer can fetch what it draws. A fn that isn't a read is refused, and a failed one rejects. Absent on a chat
   * with no hub to read from (a preview of a renderer).
   */
  readonly read?: ((fn: QualifiedName, args: Readonly<Record<string, Json>>) => Promise<Json>) | undefined;
}

/** What `attach` puts with a picture: its file name, marks on it, and words for the composer. */
export interface AttachOptions {
  readonly name?: string;
  readonly markup?: Markup;
  /** Text put in the composer with it ("About this picture: "). */
  readonly note?: string;
}

/** What every renderer gets to talk to its own system. */
export interface SystemClient<C extends ContractShape> {
  /** Whether the system is connected now. Actions sent while it is offline wait in the hub. */
  readonly online: boolean;
  /** Send an action: `system.send.save({ draft })`. */
  readonly send: { readonly [K in keyof C['actions']]: C['actions'][K] extends ActionDef<infer I, infer R, object> ? (input: I) => Delivery<R> : never };
  /**
   * Run one of the system's fns in the renderer's session, as a person would with `!fn`: `system.run.bash(args)`. The
   * args are checked with the fn's gin type. It resolves with the new run's id once the hub has started it; the run
   * shows in the chat like any other, with its approval, status, cost and undo.
   */
  readonly run: { readonly [K in keyof C['fns']]: (args: FnTypesOf<C, K>['args']) => Promise<RunId> };
}

/** The props every renderer of a system gets besides its view. */
export interface WithSystem<C extends ContractShape> {
  system: SystemClient<C>;
}

/** The props of an attachment renderer. */
export interface AttachmentView<T> {
  data: T;
  title: string;
}

/** The props of a custom input. It works with `v-model` (`defineModel<T>()` in a `<script setup>`). */
export interface InputView<T> {
  modelValue: T | undefined;
  /** Problems with the current value, from the type's checks. */
  problems: string[];
  /**
   * Draw the value without letting it be changed (a run card's args, a result): the same component is the type's
   * editor and its viewer everywhere a value of the type is drawn.
   */
  readonly: boolean;
}

/**
 * The props of a system's own config component (`system({ configComponent })`), drawn instead of or beside the gin
 * form on the review, system and pairing pages. It edits a draft and hands it back with `change`; the page saves it,
 * and the hub checks it with the config's gin type before it is stored. `system` (from `WithSystem`) reaches the
 * system for live checks: `system.send.<action>(input)` sends one of the actions `configComponent.actions` names,
 * answered at once (before the system has a valid config, without a chat). The parts of `@fnloom/sdk/client-ui`'s
 * config kit (`ConfigPage`, `ConfigSection`, …) draw it the way the app draws its own settings.
 */
export interface ConfigView<Cfg> {
  /** The config being edited: as saved until the component calls `change`, then the draft it handed back; undefined before the first save. */
  config: Cfg | undefined;
  /** The config's gin type, for its fields' docs and checks. */
  type: GinType<Cfg>;
  /** Check a candidate with the gin type and the hub's own checks: the problems, one per line; empty when it fits. */
  validate(value: Cfg): Promise<string[]>;
  /** Hand the edited config to the page, which saves it after checking. */
  change(value: Cfg): void;
}

/**
 * What the page that draws a config component offers its parts (`inject(CONFIG_HOST)`): the saved config and the draft,
 * the problems the config's gin type finds in the draft, whether a save is under way, and Save. The config kit's
 * footer (`ConfigPage`) reads it to say what is unsaved and to save; a component never needs it itself.
 */
export interface ConfigHost {
  /** The config as saved (secret fields as the hub's kept marker); undefined before the first save. */
  readonly saved: Json | undefined;
  /** The draft the component handed back last (the saved config until then). */
  readonly draft: Json | undefined;
  /** The gin type's problems with the draft, one line each (`roots.0.path: …`). */
  readonly problems: readonly string[];
  readonly busy: boolean;
  /**
   * What a first run saves when the component handed nothing back: an empty config (`{}`) when it already passes the
   * config type (every field has a default), so Save works before anything is typed; undefined otherwise, and once a
   * config is saved.
   */
  readonly blank?: Json | undefined;
  /** Save the draft (the `blank` config when there is no draft yet). */
  save(): void;
  /** Throw the draft away: the component is drawn with the saved config again. */
  revert(): void;
  /** A part that draws its own Save (the kit's footer) says so while it is drawn, so the page hides its own; returns the undo. */
  claimSave(): () => void;
}

/** Where the page that draws a config component provides `ConfigHost`. */
export const CONFIG_HOST: InjectionKey<ConfigHost> = Symbol.for('harness.configHost');

// ─── System pages ─────────────────────────────────────────────────────────────

/** The hub's web API client, typed by its spec: `host.hub.caller('records').call(query)`, the same client the app uses. */
export type HubClient = ApiClient<HubWebSpec>;

/**
 * Where a page link goes: one of the system's own pages (this one when left out), the parts under it, and its query;
 * with `system`, another system's page (`/s/<system>/<page>`), such as the item a calendar entry or a record links to.
 */
export interface PageLocation {
  /** Another system's page; this system's when left out. */
  readonly system?: string;
  readonly page?: string;
  readonly path?: readonly string[];
  readonly query?: Readonly<Record<string, string | undefined>>;
}

/** A query key bound two ways, for `v-model`: reading gives the key's value (or the fallback), writing sets it. */
export interface QueryBinding {
  value: string;
}

/**
 * The page's URL query, live: every page is a URL, so a page keeps its search, filters, tab and open item here and a
 * refresh or a shared link returns to the same place.
 */
export interface PageQuery {
  /** The query now (read reactively). */
  readonly values: Readonly<Record<string, string>>;
  get(key: string): string | undefined;
  /** Change some keys (undefined or '' removes one). It replaces the history entry unless `push` is set. */
  set(patch: Readonly<Record<string, string | undefined>>, options?: { readonly push?: boolean }): void;
  /** One key bound two ways; writing the fallback removes the key, so the URL stays short. */
  bind(key: string, fallback?: string): QueryBinding;
}

/** Props of the app's markdown view. `navigate` handles links inside the app (`/...`). */
export interface MarkdownProps { source: string; navigate?: ((href: string) => void) | undefined }
/** Props of the app's one-line text input (`v-model` is the text); `icon` is from the app's icon set, `hideLabel` keeps the label for screen readers only, `revealable` gives a password a show button. */
export interface InputProps { modelValue: string; label?: string; type?: 'text' | 'search' | 'email' | 'password' | 'url' | 'number' | 'tel'; placeholder?: string; icon?: string | undefined; clearable?: boolean; hideLabel?: boolean; hint?: string; error?: string; disabled?: boolean; size?: 'sm' | 'md'; required?: boolean; revealable?: boolean; autocomplete?: string }
/** Props of an app icon; `name` is from the app's icon set. */
export interface IconProps { name: string; size?: number; label?: string }
/** Props of the app's empty state. */
export interface EmptyProps { title: string; body?: string; icon?: string; tone?: 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' }
/** Props of the app's load state: a skeleton while loading, the problem with Retry (`@retry`), the empty state, or its slot. */
export interface LoadStateProps { loading: boolean; problem: string; ready: boolean; empty: boolean; emptyTitle?: string; emptyBody?: string; emptyIcon?: string; lines?: number }
/** Props of the chat's reasoning block (`v-model:open`). */
export interface ReasoningProps { text: string; thinking: boolean; open: boolean }
/** Props of the chat's typing dots. */
export interface TypingProps { label?: string }
/**
 * Props of the app's record picker: the records of one stored type (`type`, `tasks/Task`) the person may see, searched
 * by their words (and meaning, for an embedded type) as they type, newest first with nothing typed; each picked one is
 * a chip with its title, struck through when it is gone. The values (`v-model`) are record ids (`rec_…`); `max` 1
 * picks one. Any page may draw it (it shows only what the person may see); a config page has `ConfigRecords`.
 */
export interface RecordPickerProps {
  modelValue: readonly string[]; type: string; label: string; max?: number; placeholder?: string; hint?: string; error?: string; hideLabel?: boolean; disabled?: boolean; testid?: string;
}
/**
 * Props of the app's event log (`SharedComponents.Events`): what the person may see of the hub's events, the live
 * tail on top (unless `live` is false) and the history below, with filters and a search by meaning; each row opens
 * the event's own page. `event` starts it narrowed to an event name or pattern (`tasks/*`), `subject` to one thing.
 */
export interface EventsProps { event?: string; subject?: { kind: string; id: string } | undefined; live?: boolean }
/**
 * Props of the app's sharing card (`SharedComponents.Sharing`): who may see and use one of the person's saved fns (a
 * hook, a schedule), changed by its owner or an admin and saved as it changes. It shows nothing on a hub for one
 * person.
 */
export interface SharingProps { fn: string; title?: string; label?: string }
/** Props of the app's page frame: the title, a line about the page, and how wide it sits (`wide`, the default, and `full` take the whole width; `readable` centres a form or prose); slots `actions` and `crumb`. */
export interface FrameProps { title: string; description?: string; width?: 'readable' | 'wide' | 'full'; keepTitle?: boolean }

/**
 * The app's own components, shared with pages so a system's page looks and behaves like the rest of the app, and the
 * chat's parts are reused rather than drawn again. The app provides them; a page reads them from `host.components`.
 */
export interface SharedComponents {
  /** The frame every app page sits in, so a system's page has the same title, spacing and widths. */
  readonly Frame: Component<FrameProps>;
  /** The app's text input, for a page's search box or a field. */
  readonly Input: Component<InputProps>;
  readonly Markdown: Component<MarkdownProps>;
  readonly Icon: Component<IconProps>;
  readonly Empty: Component<EmptyProps>;
  readonly LoadState: Component<LoadStateProps>;
  readonly Reasoning: Component<ReasoningProps>;
  readonly Typing: Component<TypingProps>;
  readonly ResourceViewer: Component<ResourceViewerProps>;
  readonly ValueEditor: Component<ValueEditorProps>;
  /** Data shown readably (a fn's args or result, a payload, a record): the app's data viewer, with its JSON under Source. */
  readonly DataView: Component<DataViewProps>;
  // the app's controls, so a page's buttons, choices and dialogs are the app's own
  readonly Button: Component<ButtonProps>;
  readonly Select: Component<SelectProps>;
  readonly Textarea: Component<TextareaProps>;
  readonly Dialog: Component<DialogProps>;
  /** A panel beside an element (a widget chip's editor). */
  readonly Popover: Component<PopoverProps>;
  /** A form for a gin type, with its submit and cancel. */
  readonly Form: Component<FormProps>;
  readonly Banner: Component<BannerProps>;
  readonly Badge: Component<BadgeProps>;
  readonly Skeleton: Component<SkeletonProps>;
  readonly FnPill: Component<FnPillProps>;
  /** An approval card, answered on the page (`host.runs`' approvals in a chat, or `host.inbox`'s). */
  readonly Approval: Component<ApprovalProps>;
  /** A conversation drawn with the chat's own message, answer, reasoning and run parts. */
  readonly Conversation: Component<ConversationProps>;
  /** The chat's composer. */
  readonly Composer: Component<ComposerProps>;
  /** A picture with its image actions (`ImageProps`): every picture a page or renderer shows should use it. */
  readonly Image: Component<ImageProps>;
  /** The markup component (`ImageMarkupProps`): draw marks on a picture, or show saved ones. */
  readonly ImageMarkup: Component<ImageMarkupProps>;
  /** The records of one stored type, picked by their titles (`RecordPickerProps`): a task picker, a project picker. */
  readonly RecordPicker: Component<RecordPickerProps>;
  /** The hub's event log as the person may see it, live (`EventsProps`): "My events", a page's own events. */
  readonly Events: Component<EventsProps>;
  /** Who may see and use one of the person's saved fns (`SharingProps`). */
  readonly Sharing: Component<SharingProps>;
}

/**
 * What the app hands a system page: the person, the hub's web API (calls run as that person, so the hub's access rules
 * apply), the URL (its query, links to the system's pages and moving between them) and the app's shared components.
 * The page also gets `system` (its own system's actions and fns) like every renderer. Components under the page read
 * the same host with `inject(PAGE_HOST)`.
 */
export interface PageHost {
  /** The person looking at the page. */
  readonly user: Readonly<UserView>;
  readonly hub: HubClient;
  readonly query: PageQuery;
  /** The URL of one of the system's pages, for an `<a href>`. */
  href(to: PageLocation): string;
  /** The URL of one of the person's chats (a run's, an item's own), for an `<a href>`. */
  chatHref(session: SessionId): string;
  /** Go to one of the person's chats. */
  goChat(session: SessionId): void;
  /** The URL of a run's own page (`/run/<run>`: its result, tree, approval and Undo), for an `<a href>`. */
  runHref(run: RunId): string;
  /** Go to a run's own page. */
  goRun(run: RunId): void;
  /** The URL of an event's own page (`/event/<id>`: what happened, its payload and cause chain), for an `<a href>`. */
  eventHref(event: string): string;
  /** Go to an event's own page. */
  goEvent(event: string): void;
  /** Go to one of the system's pages (this one, with another path or query, when `page` is left out). */
  go(to: PageLocation, options?: { readonly replace?: boolean }): void;
  /**
   * Start a new chat as the person, run a fn there first when `run` is given (as the person's own run, so its approvals,
   * row actions and undo work), and go to it. The chat's agent is not woken (no model call): the chat rests with the
   * run's card until the person says something, and the agent then reads the run in its history. Rejects with the reason
   * when the chat couldn't be made.
   */
  openChat(start: ChatStart): Promise<void>;
  readonly components: SharedComponents;
  /** Runs the page starts and waits on, as the person's own runs outside any chat (or in an `attach`ed one). */
  runs(options: PageRunsOptions): PageRuns;
  /** The approvals waiting on the person outside any chat. */
  readonly inbox: PageInbox;
  readonly notify: PageNotify;
  readonly format: PageFormat;
  /**
   * Keep the page live: run `refresh` every `every` ms while the page is open and in view, and once more when it comes
   * back into view. Call it while the page sets up (it stops when the page goes).
   */
  live(refresh: () => void, every: number): void;
}

/** A chat a page starts (`host.openChat`): its title, and the fn it runs first. */
export interface ChatStart {
  readonly title: string;
  readonly run?: { readonly fn: QualifiedName; readonly args: Json };
}

/** The props of a system page (`client({ pages })`), at `/s/<system>/<page>/<path...>`. */
export interface PageView {
  /** The page's segment. */
  page: string;
  /** The URL's parts under the page (`/s/claude/session/main/abc` gives `['main', 'abc']`). */
  path: readonly string[];
  host: PageHost;
}

/** The props of a contract's config component: `defineProps<ConfigViewOf<typeof fs>>()`. */
export type ConfigViewOf<S extends AnyContract> = ConfigView<Infer<S['defs']['config']>> & WithSystem<S['defs']>;

/** The props of one of a contract's pages: `defineProps<PageViewOf<typeof claude>>()`. */
export type PageViewOf<S extends AnyContract> = PageView & WithSystem<S['defs']>;

/** The page host, for components under a page (the page itself gets it as `host`). A global symbol, like the others. */
export const PAGE_HOST: InjectionKey<PageHost> = Symbol.for('harness.pageHost');

/** What a highlighted piece of code is, which picks its colour. */
export type CodeTokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'literal';
/** A run of code of one kind, drawn as text (never as HTML). */
export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
}

/**
 * The app's syntax highlighter (Shiki, loading each language's grammar the first time it is drawn), for a page or
 * renderer that draws code itself (line numbers, change bars, selections): `inject(CODE_HIGHLIGHTER)`. `tokens` answers
 * at once with what is loaded; `prepare` loads a language and resolves true once `tokens` would answer better.
 */
export interface CodeHighlighter {
  tokens(code: string, language: string): readonly CodeToken[];
  prepare(language: string): Promise<boolean>;
  knows(language: string): boolean;
}

/** Where the app provides its highlighter. A global symbol, so a system's own bundle finds the app's. */
export const CODE_HIGHLIGHTER: InjectionKey<CodeHighlighter> = Symbol.for('harness.highlighter');

/** The props of a custom mention hover card. */
export interface MentionView<T> {
  label: string;
  target: T;
  /** How the mentioned type is shown, if the provider declares one. */
  type?: TypeDisplay;
  /** What the system's `hover` returned; `undefined` when the thing no longer exists. */
  hover: MentionHover | undefined;
}

/** The props of a resource viewer. */
export interface ResourceView {
  stat: ResourceStat;
  section?: SectionKey;
  /** The forms the hub has made of it (`markdown`, `table`, `description`, …), so a viewer can offer them. */
  forms: readonly FormKind[];
  /** Its text: the raw text, or one of its forms. */
  text(form?: FormKind): Promise<string>;
  bytes(): Promise<Uint8Array>;
}

/**
 * A viewer given as a bare component. Vue's component type takes almost any object, so one shaped like an entry
 * (`{ component, mode }`) is kept out here and checked as an entry instead.
 */
export type BareViewer<R> = R & { readonly component?: never; readonly mode?: never };

/** How a system's resource viewer sits beside the hub's: instead of its preview, or as one more mode (tab). */
export const RESOURCE_VIEWER_MODES = ['replace', 'tab'] as const;
export type ResourceViewerMode = (typeof RESOURCE_VIEWER_MODES)[number];

/**
 * A system's viewer for a resource format with how it is offered: `replace` draws instead of the hub's preview for that
 * format; `tab` adds a mode named `label` beside the hub's own (Preview, Source, the forms).
 */
export interface ResourceViewerEntry<R> {
  readonly component: R;
  readonly mode: ResourceViewerMode;
  /** The mode's name in the viewer's switch. Default: the system's name. */
  readonly label?: string;
}

type FnTypesOf<C extends ContractShape, K extends keyof C['fns']> = C['fns'][K] extends FnDef<infer T> ? T : never;
type AttachmentData<C extends ContractShape, K extends keyof C['attachments']> = C['attachments'][K] extends AttachmentDef<infer T> ? T : never;
type MentionTarget<C extends ContractShape, K extends keyof C['mentions']> = C['mentions'][K] extends MentionDef<infer T, unknown> ? T : never;

/** The props of the renderer for one of a contract's fns: `defineProps<FnViewOf<typeof fs, 'bash'>>()`. */
export type FnViewOf<S extends AnyContract, K extends keyof S['defs']['fns']> = FnView<TypesOf<S['defs']['fns'][K]>> & WithSystem<S['defs']>;
/** The props of the approval component for one of a contract's fns: `defineProps<ApprovalViewOf<typeof fs, 'edit'>>()`. */
export type ApprovalViewOf<S extends AnyContract, K extends keyof S['defs']['fns']> = ApprovalView<TypesOf<S['defs']['fns'][K]>> & WithSystem<S['defs']>;
/** The props of the result renderer for one of a contract's fns: `defineProps<ResultViewOf<typeof widgets, 'make_widget'>>()`. */
export type ResultViewOf<S extends AnyContract, K extends keyof S['defs']['fns']> = ResultView<TypesOf<S['defs']['fns'][K]>> & WithSystem<S['defs']>;
/** The props of one of a contract's attachments. */
export type AttachmentViewOf<S extends AnyContract, K extends keyof S['defs']['attachments']> = AttachmentView<Infer<S['defs']['attachments'][K]['data']>> & WithSystem<S['defs']>;
/** The props of the input for one of a contract's types. */
export type InputViewOf<S extends AnyContract, K extends keyof S['defs']['types']> = InputView<ValueOf<S['defs']['types'][K]>> & WithSystem<S['defs']>;

/** A fn's types with its values erased: what the runtime holds once it has decoded a run with the fn's own gin types. */
type DecodedFn = Omit<UntypedFn, 'args' | 'result' | 'state' | 'form'> & { args: unknown; result: unknown; state: Record<string, unknown>; form: unknown };

/**
 * The props the runtime mounts a renderer with, for any system, with the contract's types erased. Values are
 * `unknown`, not JSON: `ClientRuntime` decodes the wire JSON (`WireViews`) with the contract's gin types first (a
 * timestamp becomes a `Date`), and only its view builders make these. Each is the typed view above at its widest, so
 * a change to a view changes what the runtime must build.
 */
export interface AnyViews {
  /** A fn's renderer. `submit` is undefined for a fn that declares no form, as its typed view says. */
  fn: Omit<FnView<DecodedFn>, 'submit'> & { submit: FnView<DecodedFn>['submit'] | undefined } & WithSystem<ContractShape>;
  attachment: AttachmentView<unknown> & WithSystem<ContractShape>;
  /** A custom input's extra props; the form adds the `InputView` ones (`modelValue`, `problems`, `readonly`) as it draws. */
  input: WithSystem<ContractShape>;
  mention: MentionView<unknown> & WithSystem<ContractShape>;
  resource: ResourceView & WithSystem<ContractShape>;
  config: ConfigView<unknown> & WithSystem<ContractShape>;
  page: PageView & WithSystem<ContractShape>;
  /** A result renderer: a fn's own gets its run decoded; a kind's gets the JSON as it is. */
  result: ResultView<DecodedFn> & WithSystem<ContractShape>;
  /** A fn's approval component, its args decoded. */
  approval: ApprovalView<DecodedFn> & WithSystem<ContractShape>;
}

/**
 * What a host (the chat) hands the runtime to build a view: the stored, wire form of every value (JSON), and what
 * finds the renderer. The runtime decodes the values with the system's gin types into `AnyViews`.
 */
export interface WireViews {
  fn: Omit<FnView<UntypedFn>, 'submit' | 'state'> & { fn: QualifiedName; kind: QualifiedName | undefined; state: Readonly<Record<string, Json>> };
  attachment: AttachmentView<Json> & { attachment: QualifiedName };
  mention: Omit<MentionView<Json>, 'type'> & { provider: QualifiedName };
  result: ResultView<UntypedFn> & { kind: QualifiedName | undefined };
  /**
   * A waiting run's approval, its args as JSON, answered through `answer` (the app's own path, the same as its card's);
   * the runtime encodes edited args with the fn's types before they go.
   */
  approval: Omit<ApprovalView<UntypedFn>, 'approve' | 'decline' | 'args'> & {
    args: Json;
    readonly answer: (input: { readonly approve: boolean; readonly args?: Json; readonly remember?: Remember; readonly reason?: string }) => Promise<ApprovalOutcome>;
  };
}

/** A renderer and the props the runtime built for it. */
export interface Mount<K extends keyof AnyViews> {
  readonly component: Component;
  readonly props: AnyViews[K];
}

/**
 * A custom input as a form mounts it: its component and system, how a stored (JSON) value reads into what the input
 * edits, and how an edited value writes back to JSON (undefined when it doesn't fit the type).
 */
export interface InputMount extends Mount<'input'> {
  decode(value: Json | undefined): unknown;
  encode(value: unknown): Json | undefined;
}

/**
 * The colours a visual draws with, resolved for the current theme from the web app's tokens: the categorical series
 * colours (`--chart-1` … `--chart-8`, the first the accent), the text and muted text, the grid lines, the surface
 * behind the chart, a rise and a fall (`up` and `down`: the theme's ok and danger colours, for candles and changes)
 * and the app's font. Build an ECharts theme from it; it changes when the theme does.
 */
export interface VisualPalette {
  readonly series: readonly string[];
  readonly text: string;
  readonly muted: string;
  readonly grid: string;
  readonly surface: string;
  readonly up: string;
  readonly down: string;
  readonly font: string;
  readonly dark: boolean;
}

/** A range a visual shows, as its range args take it: a calendar's month, a zoomed time axis (ISO dates or instants). */
export interface VisualRange {
  readonly from: string;
  readonly to: string;
}

/**
 * The props of a visual (an entry of a registry such as the hub's `hub/visuals`): the rows to draw, their column facts
 * (`resultFacts`), the columns bound to each channel (`bind`, complete: the widget's or the default binding), the style
 * picked in the style picker, and the theme's colours; the result's `title` (a chart's accessible name) and, where
 * the page offers one, the `opener` of a row's actions (with no drill and no opener, a mark opens nothing, so it
 * shouldn't point).
 */
export interface VisualView {
  table: ResultTable;
  facts: ResultFacts;
  bind: VisualBinding;
  style: string;
  palette: VisualPalette;
  title?: string | undefined;
  opener?: VisualRowOpener | undefined;
  /** The look the result asks of it (`OfferedVisual.options`, as the system that draws it defines them); absent: its own. */
  options?: Readonly<Record<string, Json>> | undefined;
}

/** A button on each row that opens what it offers (a widget's row actions, a record), as the page around a visual has it. */
export interface VisualRowOpener {
  /** The button's label ("Actions", "Open"). */
  readonly label: string;
  /** Whether a row offers anything. */
  has(row: readonly Json[]): boolean;
  open(row: readonly Json[]): void;
}

/** The kinds of image a visual can export. */
export type VisualImageKind = 'png' | 'svg';
/** An image of what a visual draws, as a data URL. */
export type VisualImageExport = (kind: VisualImageKind) => string;
/** Where the result view lets the visual it draws offer Export image (`inject(VISUAL_IMAGE)`; set while mounted, cleared on unmount). */
export interface VisualImageSlot {
  set(exporter: VisualImageExport | undefined): void;
}
/** The result view's image export slot, for a visual that draws an image (a chart). */
export const VISUAL_IMAGE: InjectionKey<VisualImageSlot> = Symbol.for('harness.visualImage');
/** Whether a click on a row's mark drills into it (a widget with a drill): the widget view provides it; absent outside one. */
export const VISUAL_DRILLABLE: InjectionKey<Readonly<Ref<boolean>>> = Symbol.for('harness.visualDrillable');

/**
 * What a visual emits, with the checks Vue runs on each (`defineEmits(VISUAL_EMITS)`, or `emits: VISUAL_EMITS`):
 * `drill` with the index of the clicked row (a bar, slice or point: the widget runs its drill, else opens the row's
 * action menu), and `range` when the person zooms a time axis or turns a calendar's month (the widget sets its range
 * args and runs again).
 */
export const VISUAL_EMITS = {
  drill: (rowIndex: number): boolean => Number.isInteger(rowIndex) && rowIndex >= 0,
  range: (range: VisualRange): boolean => range.from <= range.to,
};
export type VisualEmits = typeof VISUAL_EMITS;

/** The axis colours of a visual theme: lines and ticks in the grid colour, labels muted. */
interface VisualAxisTheme {
  readonly axisLine: { readonly lineStyle: { readonly color: string } };
  readonly axisTick: { readonly lineStyle: { readonly color: string } };
  readonly axisLabel: { readonly color: string };
  readonly splitLine: { readonly lineStyle: { readonly color: string } };
}

/** An ECharts theme object (`init(el, visualTheme(palette))`), so a system's chart looks like the built-in ones. */
export interface VisualTheme {
  readonly color: readonly string[];
  readonly backgroundColor: string;
  readonly textStyle: { readonly color: string };
  readonly legend: { readonly textStyle: { readonly color: string } };
  readonly tooltip: { readonly backgroundColor: string; readonly borderColor: string; readonly textStyle: { readonly color: string } };
  readonly categoryAxis: VisualAxisTheme;
  readonly valueAxis: VisualAxisTheme;
  readonly timeAxis: VisualAxisTheme;
  readonly logAxis: VisualAxisTheme;
}

/** The ECharts theme for a palette: series in the palette's order, text and axes in its colours, no background of its own. */
export function visualTheme(palette: VisualPalette): VisualTheme {
  const axis: VisualAxisTheme = {
    axisLine: { lineStyle: { color: palette.grid } }, axisTick: { lineStyle: { color: palette.grid } },
    axisLabel: { color: palette.muted }, splitLine: { lineStyle: { color: palette.grid } },
  };
  return {
    color: [...palette.series], backgroundColor: 'transparent', textStyle: { color: palette.text },
    legend: { textStyle: { color: palette.muted } },
    tooltip: { backgroundColor: palette.surface, borderColor: palette.grid, textStyle: { color: palette.text } },
    categoryAxis: axis, valueAxis: axis, timeAxis: axis, logAxis: axis,
  };
}

/**
 * One visual a system adds to a registry: the component that draws it, and an optional `veto`. Whether a result fits
 * and how it ranks come from the contribution's declared shape (`visual({ shape })`, core's `rankVisuals`), the same in
 * the hub, the widget agent and the browser; `veto` can only take a fit away (a reason in words), never score one. Keep
 * it cheap and pure: it runs for every result the person sees.
 */
export interface VisualEntry<C extends ContractShape> {
  veto?(table: ResultTable, facts: ResultFacts): string | undefined;
  component: Renderer<VisualView & WithSystem<C>>;
}

/** A system's renderers, typed by its contract. Every renderer also gets `system` to send its system actions. */
export interface ClientRenderers<C extends ContractShape> {
  /** How calls of a fn are drawn in the chat. */
  fns?: { readonly [K in keyof C['fns']]?: Renderer<FnView<FnTypesOf<C, K>> & WithSystem<C>> };
  /**
   * How a finished run's result is drawn, by fn, or by kind for a fn of a kind with none of its own: only the result,
   * under the app's own run line (a fn renderer, which draws the whole run, wins over these).
   */
  results?: {
    readonly fns?: { readonly [K in keyof C['fns']]?: Renderer<ResultView<FnTypesOf<C, K>> & WithSystem<C>> };
    readonly kinds?: { readonly [K in keyof C['kinds']]?: Renderer<ResultView<UntypedFn> & WithSystem<C>> };
  };
  /**
   * How a run of one of its fns waiting for approval is drawn (`ApprovalView`), by fn: inside the app's approval frame,
   * in the chat, the inbox and the run's page. It may answer with the args changed (unless the fn says `editable:
   * false`); the hub checks those as a new call. Without one, the app's own card shows (with its Edit).
   */
  approvals?: {
    readonly fns?: { readonly [K in keyof C['fns']]?: Renderer<ApprovalView<FnTypesOf<C, K>> & WithSystem<C>> };
  };
  /** How a fn of a kind is drawn when the fn has no renderer of its own. */
  kinds?: { readonly [K in keyof C['kinds']]?: Renderer<FnView<UntypedFn> & WithSystem<C>> };
  attachments?: { readonly [K in keyof C['attachments']]?: Renderer<AttachmentView<AttachmentData<C, K>> & WithSystem<C>> };
  /** Inputs for the system's named types (used in `!` forms and handler prompts). */
  inputs?: { readonly [K in keyof C['types']]?: Renderer<InputView<ValueOf<C['types'][K]>> & WithSystem<C>> };
  /** Custom hover cards for mentions (otherwise the hub draws the `MentionHover`). */
  mentions?: { readonly [K in keyof C['mentions']]?: Renderer<MentionView<MentionTarget<C, K>> & WithSystem<C>> };
  /**
   * Viewers for resource formats (`markdown`, `csv`, a system's own), shared by format across systems. A bare
   * component replaces the hub's preview; `{ component, mode: 'tab', label }` adds a mode beside it.
   */
  resources?: Readonly<Record<string, BareViewer<Renderer<ResourceView & WithSystem<C>>> | ResourceViewerEntry<Renderer<ResourceView & WithSystem<C>>>>>;
  /**
   * Visuals this system adds to registries, by registry (`hub/visuals`) and name. Each must be listed in
   * the contract's `contributes`, which is how the hub and the web app know to load this bundle for that registry.
   */
  visuals?: Readonly<Record<QualifiedName, Readonly<Record<string, VisualEntry<C>>>>>;
  /** Items this system adds to plain result tables' 3-dot menus, by name (`ResultItemEntry`: the widgets system's "Make a widget"). */
  resultItems?: Readonly<Record<string, ResultItemEntry>>;
  /**
   * Actions this system adds to every picture the app shows (its action bar and menu), by name (`ImageActionEntry`: the
   * images system's "Edit…", "Save to my images"). Each must be listed in the contract's `contributes` under the
   * `hub/image-actions` registry, which is how the app knows to load this bundle for pictures.
   */
  imageActions?: Readonly<Record<string, ImageActionEntry>>;
  /**
   * Config components by name. The one the contract's `configComponent` names is drawn for the system's config; it must
   * be here, and every component here must be the one named.
   */
  configs?: Readonly<Record<string, Renderer<ConfigView<Infer<C['config']>> & WithSystem<C>>>>;
  /**
   * Page components by name: each page the contract declares (`system({ pages })`) names one here, and every one here
   * is named by a page.
   */
  pages?: Readonly<Record<string, Renderer<PageView & WithSystem<C>>>>;
}

/**
 * A built client module: a system's renderers, typed by its contract, and the contract itself (so the chat checks
 * action inputs and results with the system's own gin types). The chat UI loads it from the hub.
 */
export interface ClientModule<C extends ContractShape = ContractShape> {
  readonly system: string;
  readonly contract: SystemContract<string, C>;
  readonly renderers: ClientRenderers<C>;
}

/** Declare a system's renderers in `client/`. */
export function client<N extends string, C extends ContractShape>(contract: SystemContract<N, C>, renderers: ClientRenderers<C>): ClientModule<C> {
  for (const [registry, entries] of Object.entries(renderers.visuals ?? {})) {
    for (const name of Object.keys(entries)) {
      const declared = contract.contributes.find((c) => c.registry === registry && c.name === name);
      if (declared === undefined) {
        throw new Error(`system ${contract.name}: visual ${registry} ${name} is not in the contract's contributes.`);
      }
      if (declared.shape === undefined) {
        throw new Error(`system ${contract.name}: visual ${registry} ${name} needs a declared shape (visual({ shape })).`);
      }
    }
  }
  for (const name of Object.keys(renderers.imageActions ?? {})) {
    if (!contract.contributes.some((c) => c.registry === HUB_IMAGE_ACTIONS && c.name === name)) {
      throw new Error(`system ${contract.name}: image action ${name} is not in the contract's contributes (imageAction({ name: '${name}', label })).`);
    }
  }
  const named = contract.configComponent?.component;
  for (const name of Object.keys(renderers.configs ?? {})) {
    if (name !== named) { throw new Error(`system ${contract.name}: config component ${name} is not the contract's configComponent.`); }
  }
  if (named !== undefined && renderers.configs?.[named] === undefined) {
    throw new Error(`system ${contract.name}: the contract's configComponent ${named} has no component in client({ configs }).`);
  }
  checkPages(contract, renderers.pages ?? {});
  return { system: contract.name, contract, renderers };
}

/** Every page the contract declares has its component, and every page component is named by a page. */
function checkPages(contract: AnyContract, pages: Readonly<Record<string, unknown>>): void {
  const named = new Set(contract.pages.map((page) => page.component));
  for (const name of Object.keys(pages)) {
    if (!named.has(name)) { throw new Error(`system ${contract.name}: page component ${name} is not named by any of the contract's pages.`); }
  }
  for (const page of contract.pages) {
    if (pages[page.component] === undefined) { throw new Error(`system ${contract.name}: page ${page.segment} names component ${page.component}, which client({ pages }) doesn't have.`); }
  }
}

/** The props of `ResourceViewer`. */
export interface ResourceViewerProps {
  uri: ResourceUri;
  section?: SectionKey;
  /** Show a compact preview instead of the full view. */
  compact?: boolean;
}

/**
 * Shows any resource with the viewer for its format, from the hub or any system. The chat provides it under this
 * key; inside a renderer, `inject(RESOURCE_VIEWER)` gives the component. The key is a global symbol, so a system's
 * separately built bundle sees the same one.
 */
export const RESOURCE_VIEWER: InjectionKey<Component<ResourceViewerProps>> = Symbol.for('harness.resourceViewer');

// ─── What a form renderer reads from the chat ─────────────────────────────────

/** A form's answer as it was sent: the run's `input-answer` part, without its type tag. */
export type InputAnswer = Omit<Extract<MessagePart, { type: 'input-answer' }>, 'type'>;

/** Sending a form's answers, and the answers already sent. */
export interface InputAnswers {
  /** Add a user message whose only part is this `input-answer`; rejects with the reason when it couldn't be sent. */
  send(answer: InputAnswer): Promise<void>;
  /** The answer sent for a run's form, if one was (read reactively). */
  answerOf(run: RunId): InputAnswer | undefined;
}

/**
 * The props of the chat's gin value editor, as a renderer binds them. `type` is a gin `TypeDef`; the editor reads any
 * definition (and says when it can't), so it takes `unknown`, which a renderer's `TypeDef` fits.
 */
export interface ValueEditorProps {
  type: unknown;
  modelValue: Json | undefined;
  readonly?: boolean;
}

/**
 * The props of the app's data viewer: a JSON value (or JSON text) as a tree whose branches open and close, each value by
 * what it is (long text folded, links, dates, ids), an array of like objects as a small table, a search that narrows it,
 * copying a value or its path, and the JSON itself under Source. With `type` (a gin `TypeDef`) its fields read by their
 * labels and docs. `place` names where it shows, so Viewer or Source is remembered there.
 */
export interface DataViewProps {
  value?: Json | undefined;
  /** JSON text, in place of `value`. */
  text?: string | undefined;
  type?: unknown;
  label?: string;
  place?: string;
  compact?: boolean;
  /** Px; 0 for no limit. */
  maxHeight?: number;
}

/**
 * Sends a form's answers as a hidden user message (one `input-answer` part, which the chat hides and the model reads
 * in `<input-answer>` tags). The chat provides it; like `RESOURCE_VIEWER`, the key is a global symbol.
 */
export const INPUT_ANSWERS: InjectionKey<InputAnswers> = Symbol.for('harness.inputAnswers');
/** The chat's gin value editor (`v-model` over the JSON value). */
export const VALUE_EDITOR: InjectionKey<Component<ValueEditorProps>> = Symbol.for('harness.valueEditor');
/** The look picked in a result's Settings (a visual and its style, by their labels), which the result may keep as its own. */
export interface ResultLook {
  readonly visual: string;
  readonly style: string;
}

/**
 * What the result view's `controls` slot gives a system's controls (the widgets system's chip row): the output the
 * level shown was read from (to read the system's own fields), the args it ran with, whether it is reading, whether it
 * can be run again, and `run`, which runs it again with other args (resolving whether that worked).
 */
export interface ResultControls {
  readonly value: Json | undefined;
  readonly args: Readonly<Record<string, Json>>;
  readonly busy: boolean;
  readonly editable: boolean;
  run(args: Readonly<Record<string, Json>>): Promise<boolean>;
}

/** The result a system's result item is offered on: the fn that returned it, its args and its rows. */
export interface ResultItemView {
  readonly fn: QualifiedName;
  readonly args: Json | undefined;
  readonly table: ResultTable;
  /** The rows came from a write. */
  readonly readOnly: boolean;
}

/**
 * An item a system adds to the 3-dot menu of plain result tables (`client({ resultItems })`; the widgets system's
 * "Make a widget"): its words and icon, whether a result offers it, and what it does, with a way to ask the agent
 * (`ask(text, send)`, absent where no agent is open).
 */
export interface ResultItemEntry {
  readonly label: string;
  readonly icon?: string;
  offered(view: ResultItemView): boolean;
  run(view: ResultItemView, ask: (text: string, send: boolean) => Promise<boolean>): Promise<void>;
}

// ─── Image actions ────────────────────────────────────────────────────────────

/** The hub's registry of image actions: every system's `client({ imageActions })` entry is listed in its contract under it. */
export const HUB_IMAGE_ACTIONS = 'hub/image-actions';

/** What `imageAction()` takes: the action's name (its key in `client({ imageActions })`), its words and icon. */
export interface ImageActionInput {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly icon?: string;
}

/**
 * An image action this system adds, for `system(name, { contributes: [imageAction(...)] })`: listing it tells the hub
 * and the app to load this system's client build for pictures. Its `offered` and `run` go in
 * `client({ imageActions: { <name>: { label, offered, run } } })`.
 */
export function imageAction(input: ImageActionInput): ContributionDecl {
  return ContributionDecl.parse({
    registry: HUB_IMAGE_ACTIONS, name: input.name, label: input.label,
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.icon === undefined ? {} : { icon: input.icon }),
  });
}

/** Where the app is showing a picture, so an action knows whether it fits. */
export type ImageWhere = 'message' | 'result' | 'markdown' | 'resource' | 'artifact' | 'page' | 'composer';

/**
 * A picture the app shows, as image actions see it: what is drawn (`src`), the hub resource and bytes behind it when
 * the hub has them, its name, type and size, where it is shown, and the chat and run around it.
 */
export interface ImageActionView {
  /** The URL the app draws it from. */
  readonly src: string;
  /** The hub resource it is, when it is one. */
  readonly uri?: ResourceUri;
  /** Its bytes in the hub's content store, when the hub has them. */
  readonly ref?: ContentRef;
  readonly name: string;
  readonly mime: string;
  readonly width?: number;
  readonly height?: number;
  readonly where: ImageWhere;
  readonly session?: SessionId;
  readonly run?: RunId;
  /** From another host and not in the hub yet: the app imports it (`hub/resource_import`) before an action runs. */
  readonly outside?: boolean;
}

/** What an image action can do besides its own work. */
export interface ImageActionHost {
  /**
   * Put the picture in a chat's composer: the open chat's, or outside a chat the one the person picks (the open or last
   * chat, a few recent ones, or a new chat). False when the person backed out or it couldn't.
   */
  attach(picture: ContentRef | ResourceUri, options?: AttachOptions): Promise<boolean>;
  /** Ask the agent (send now, or put the text in the composer). False when no chat could take it. */
  ask(text: string, send: boolean): Promise<boolean>;
  /**
   * Run a fn as the person's own run (its approvals, cost and undo as any run): in the open chat, or outside a chat in
   * the one the person picks (the open or last chat, a recent one, or a new chat), and go there. Resolves when the run
   * ends, with how it ended; not ok when the person backed out.
   */
  run(fn: QualifiedName, args: Json): Promise<RunOutcome>;
  /** Open the markup component over the picture; resolves with the marks when the person is done, undefined when they cancel. */
  markup(view: ImageActionView, mode: 'show' | 'edit'): Promise<Markup | undefined>;
  /** Start a new chat as the person (running a fn there first when `run` is given) and go to it. */
  openChat(start: ChatStart): Promise<void>;
  /** Go to a path in the app (a system page). */
  navigate(path: string): void;
  /** A short note to the person ("Saved to your images"). */
  notify(text: string, tone?: 'ok' | 'warn' | 'danger'): void;
}

/**
 * An action a system adds to pictures (`client({ imageActions })`): its words and icon, the group it sits in (the
 * action bar and menu order groups: open, chat, edit, share), whether a picture offers it, and what it does.
 */
export interface ImageActionEntry {
  readonly label: string;
  readonly icon?: string;
  readonly group?: 'open' | 'chat' | 'edit' | 'share';
  offered(view: ImageActionView): boolean;
  run(view: ImageActionView, host: ImageActionHost): Promise<void>;
}

/**
 * Props of the app's picture (`components.Image`): the one way the app draws a picture, with its action bar when
 * opened large and its corner menu (a long press on a phone). Give `uri` or `refs` when the hub has it, so actions work
 * on it without importing; `actions: false` draws it plain.
 */
export interface ImageProps {
  /** Its address; a hub resource's uri (`hub://resources/…`) is drawn from the hub. */
  src: string;
  alt?: string | undefined;
  name?: string | undefined;
  mime?: string | undefined;
  uri?: ResourceUri | undefined;
  contentRef?: ContentRef | undefined;
  where: ImageWhere;
  session?: SessionId | undefined;
  run?: RunId | undefined;
  /** Saved marks drawn over it, look only (numbered pins and shapes). */
  markup?: Markup | undefined;
  /** How it sits: `thumb` (a small square), `fit` (within its box), `full` (its own width). */
  size?: 'thumb' | 'fit' | 'full' | undefined;
  actions?: boolean | undefined;
  /** From another host and not in the hub yet (its actions import it first). */
  outside?: boolean | undefined;
}

/**
 * Props of the app's markup component (`components.ImageMarkup`, `v-model:markup`): draws marks over a picture.
 * `show`: marks are notes (saved or sent with the picture); `edit`: the same, with the `edit` slot under the picture
 * for a prompt and model (the images system's edit panel); `look`: saved marks only, nothing to draw. `marks` limits the
 * marks offered (every kind by default). Emits `done` with the marks, and `cancel`.
 */
export interface ImageMarkupProps {
  src: string;
  markup?: Markup | undefined;
  mode: 'show' | 'edit' | 'look';
  marks?: readonly MarkKind[] | undefined;
  /** The picture's size in pixels when known (else read from the loaded picture). */
  width?: number | undefined;
  height?: number | undefined;
  /** The picture's name, for its accessible label. */
  alt?: string | undefined;
  /** The words on the Done button ("Done" by default). */
  doneLabel?: string | undefined;
  /** Cancel and Done under the picture (true by default); false when the page has its own (a comment box in the `edit` slot). */
  buttons?: boolean | undefined;
}

/**
 * The props of the app's result view, as a renderer binds them: a result table, or a shown result (core's
 * `ShownResult`, such as a widget's run), drawn with every fitting visual, its pager, drill and row actions. With `fn`,
 * it reads that fn again (other args, pager, refresh); without, it draws only what it has (a preview). `keepLook`
 * offers keeping the look picked in Settings; it resolves true when it was kept (or asked for). Its `controls` slot
 * (slot props `ResultControls`) is where a system draws its own controls above the rows (the widgets system's chips).
 */
export interface ResultViewProps {
  value: Json;
  title: string;
  fn?: QualifiedName | undefined;
  args?: Json | undefined;
  /** Where it keeps its drill levels and picks (a run's id), so two views of one result don't share them. */
  viewKey?: string | undefined;
  keepLook?: ((look: ResultLook) => Promise<boolean>) | undefined;
}

/** The app's shared components for any renderer (`inject(APP_COMPONENTS)`), in a chat or on a page; a page also has them as `host.components`. */
export const APP_COMPONENTS: InjectionKey<SharedComponents> = Symbol.for('harness.appComponents');
/** The app's result view (`inject(RESULT_VIEW)`), provided app-wide, so result renderers draw with it wherever a run card is. */
export const RESULT_VIEW: InjectionKey<Component<ResultViewProps>> = Symbol.for('harness.resultView');
/** The open chat's host for renderers (asking the agent, waiting for a run); absent outside a chat. */
export const CHAT_HOST: InjectionKey<ChatHost> = Symbol.for('harness.chatHost');
/** Whether the hub has more than one person (a reactive getter), so a renderer offers who may use what it saves. */
export const ACCESS_INFO: InjectionKey<Readonly<AccessInfo>> = Symbol.for('harness.accessInfo');

/**
 * A system's visual for a result, as the chat's client runtime finds it among every loaded contribution: not vetoed,
 * with what the result view needs to mount it. The view ranks these with the built-in visuals (`rankedVisuals`).
 */
export interface VisualOption {
  readonly system: string;
  readonly name: string;
  /** What the switcher shows ("Waffle"): the contribution's `label` in the contract. */
  readonly label: string;
  /** An icon name from the web app's icon set, when the contribution names one. */
  readonly icon?: string;
  /** The data it draws, as declared. */
  readonly shape: VisualShape;
  readonly component: Component;
  /** The `system` prop its component gets beside `VisualView`. */
  readonly client: SystemClient<ContractShape>;
}

/** The systems' visuals of a registry that a result may use: not vetoed, in load order (`ClientRuntime.visuals`). */
export interface VisualSource {
  visuals(registry: QualifiedName, table: ResultTable, facts: ResultFacts): readonly VisualOption[];
}

/**
 * Every loaded system's visuals for a registry (the chat provides its client runtime's), so a result view can offer
 * visuals other systems contribute. Without it, a view falls back on its own system's visuals.
 */
export const VISUALS: InjectionKey<VisualSource> = Symbol.for('harness.visuals');

/** The props of the chat's visibility editor, as a renderer binds them (`v-model` over the rule). */
export interface ShareEditorProps {
  modelValue: ShareRule;
  /** The editor's label ("Who can use it" when absent). */
  label?: string;
}

/**
 * The chat's visibility editor: Only me, Me and chosen people (with the hub's people-and-groups picker), or Everyone,
 * the same control as everywhere else in the app. The chat provides it on a hub with more than one person.
 */
export const SHARE_EDITOR: InjectionKey<Component<ShareEditorProps>> = Symbol.for('harness.shareEditor');
