<script setup lang="ts">
/**
 * One open chat, wired to its stores: the header, the thread (messages, answers with their runs, notes, day
 * separators), the composer and everything around it (approvals and questions, the `!` form, background work,
 * suggestions while writing, the meta row). It turns what the person does into store calls and URL moves, and
 * leaves drawing to the components. Panels (a run, the tree, an LLM call) open through the URL, by emitting. It also
 * gives systems' input forms what they need (sending answers, the gin value editor, whether the hub has many people),
 * marks answers the model wrote without its prompt cache, and in debug mode shows the messages the chat hides.
 */
import {
  ResourceUri, splitName, type ChatFnMode, type Compaction, type Markup, type Display, type QualifiedName, type ChatMessage, type Json, type Link, type LlmInteractionId, type MessageId, type MessagePart,
  type RunId, type SessionId, type SystemName, type TurnId,
} from '@fnloom/core';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useStores } from '../../state/stores.ts';
import { links } from '../../app/routes.ts';
import { copyText, UiButton, UiEmpty, UiIcon, UiPopover, UiSkeleton, useMediaQuery } from '../../ui/index.ts';
import { COMPACT_QUERY } from '../../state/layout.ts';
import { TICK, useTicker } from '../clock.ts';
import { isRememberable } from '../../components/approvals/rules.ts';
import { RESULTS_HOST } from '../../components/results/builtin.ts';
import { TABLE_HOST } from '../../components/tables/tables.ts';
import { useRouteQuery } from '../../app/url.ts';
import { ROUTES } from '../../app/routes.ts';
import { settledRun, threadChatHost, threadTableHost, type ThreadTableDeps } from '../state/table-host.ts';
import { dictationMode } from '../state/voice.ts';
import { CHAT_HOST, safeHref } from '@fnloom/sdk';
import ApprovalTray from '../components/ApprovalTray.vue';
import AssistantAnswer from '../components/AssistantAnswer.vue';
import BackgroundStrip from '../components/BackgroundStrip.vue';
import BudgetCard from '../components/BudgetCard.vue';
import WaitingMessageBar from '../components/WaitingMessageBar.vue';
import CacheMissRule from '../components/CacheMissRule.vue';
import CompactionDialog from '../components/CompactionDialog.vue';
import CompactionRule from '../components/CompactionRule.vue';
import ChatHeader from '../components/ChatHeader.vue';
import ChatScroller from '../components/ChatScroller.vue';
import Composer from '../components/Composer.vue';
import ComposerMeta from '../components/ComposerMeta.vue';
import DraftSuggestions from '../components/DraftSuggestions.vue';
import ChatSuggestions from '../components/ChatSuggestions.vue';
import HandlerCard from '../components/HandlerCard.vue';
import HoverCard from '../components/HoverCard.vue';
import InvocationForm from '../components/InvocationForm.vue';
import NoteRow from '../components/NoteRow.vue';
import SettingsChangeRow from '../components/SettingsChangeRow.vue';
import ReceivedRow from '../components/ReceivedRow.vue';
import PendingAnswer from '../components/PendingAnswer.vue';
import PendingMessage from '../components/PendingMessage.vue';
import Starters from '../components/Starters.vue';
import TurnNotice from '../components/TurnNotice.vue';
import CompareDialog from '../components/CompareDialog.vue';
import { detailShape, isSettled, RECEIVED_CARD_KIND, type CompareVariantInput } from '@fnloom/core';
import type { ApprovalView, ComposerHandle, HeaderAction, MessageAction, RenderView, ScrollerHandle, Starter } from '../components/types.ts';
import UserMessage from '../components/UserMessage.vue';
import ConfirmDialog from '../../admin/components/ConfirmDialog.vue';
import { isTouch } from '../dom.ts';
import { GIN_INPUTS } from '../../gin/registry.ts';
import GinValueView from '../../gin/GinValueView.vue';
import { ACCESS_INFO, INPUT_ANSWERS, SHARE_EDITOR, threadInputAnswers, VALUE_EDITOR, VISUALS } from '../state/input-host.ts';
import ShareEditor from '../../components/access/ShareEditor.vue';
import { mentionToken, methodArgs, methodsOf, placeholderFor, STOPPED_SUBAGENT_PLACEHOLDER, type DraftMention, type MethodOffer } from '../logic/composer.ts';
import { clamp } from '../logic/format.ts';
import { heldBanners, type HeldSystem } from '../logic/held.ts';
import { mayChangeLimit, withCeiling, type LimitChoice } from '../logic/limits.ts';
import SubagentBar from '../components/limits/SubagentBar.vue';
import TurnLimitsChip from '../components/limits/TurnLimitsChip.vue';
import { agentName, fnLabel, humanize, localName } from '../logic/labels.ts';
import { DEFAULT_FN_MODE, FN_MODE_WORDS } from '../logic/modes.ts';
import { STATUS_LINE, statusLine, type RunView } from '../logic/runs.ts';
import { agentOptions, budgetMeter, messageSuggestions, modelLabel, whoAnswers, type SuggestionItem } from '../logic/session.ts';
import { answerModelWords, chatModelWords } from '../logic/model-names.ts';
import { chosenModel, deprecatedText } from '../logic/models.ts';
import { dayStart, failureReason, messageText, threadItems, type MentionPart, type ThreadItem } from '../logic/thread.ts';
import { Kept, keepItems } from '../logic/stable.ts';
import { sendDraft } from '../state/send.ts';
import type { Branched } from '../state/branch.ts';
import type { Outcome } from '../../ui/types.ts';
import { keptCount, type BudgetAsk } from '../state/thread.ts';
import { CARD_FOLDS, isDiff } from '../state/card-folds.ts';
import { fnKind } from '../state/collapse.ts';
import { DIFF_KIND, GROUP_KIND } from '../state/view-prefs.ts';
import { messageActions, turnVerbs, type ControlVerb, type TurnVerb } from '../logic/controls.ts';
import type { ChatPanel } from '../url.ts';
import { downloadPicture, IMAGE_CHAT, type ImageChat } from '../../ui/image/actions.ts';
import { IMAGE_CONTROLLER } from '../../images/app.ts';
import { SCREENSHOT_FN } from '../../images/controller.ts';
import { stagePicture } from '../../images/attach.ts';

const props = withDefaults(defineProps<{
  session: SessionId;
  compact: boolean;
  /** The thread's column is narrow (a phone, or a panel beside it): words give way to icons. */
  narrow?: boolean;
  /** The header carries the app's navigation button (the app's top bar is hidden). */
  nav?: boolean;
  flash?: MessageId | undefined;
  /** Debug mode: show the messages and parts the chat hides. */
  debug?: boolean;
}>(), { narrow: false, nav: false, flash: undefined, debug: false });
const emit = defineEmits<{
  run: [id: RunId]; llm: [id: LlmInteractionId]; details: [turn: TurnId]; tree: [turn: TurnId]; resource: [uri: ResourceUri];
  panel: [panel: ChatPanel]; sessions: []; nav: []; newChat: []; message: [id: MessageId]; shortcuts: []; remove: []; debug: [on: boolean];
  /** Export the chat (the menu's Export chat…). */
  export: [];
  /** Open an A/B compare (a compared turn) over the chat. */
  compare: [turn: TurnId];
}>();

const { chat, toasts, session: auth, connection, data, resources, contextInsight, limits, modelVisibility } = useStores();
const router = useRouter();
const thread = chat.thread(props.session);
const composer = chat.composer(props.session);
const suggest = chat.suggestions(props.session);
/** The request cost warning while writing (the admin's threshold): asked again as the draft and its files change. */
const costWarning = chat.costWarning(props.session);
watch(() => composer.uploads.items.value.length, (files) => { costWarning.update(composer.text.value, files); });
const voice = chat.voice();
const caps = chat.capabilities;
const touch = isTouch();

const scroller = ref<ScrollerHandle | null>(null);
const composerBox = ref<ComposerHandle | null>(null);
/** A phone's screen (the compact shell's): Dense answers open their calls in a bottom sheet, not under their line. */
const phone = useMediaQuery(COMPACT_QUERY);
const now = useTicker(() => thread.running.value || voice?.state.value === 'recording' || thread.background.value.length > 0);
const note = ref('');
let noteTimer: ReturnType<typeof setTimeout> | undefined;

const me = computed(() => auth.user.value?.id);
const record = computed(() => thread.session.value);
/** The chat's own model, when it is deprecated: the model chip warns (its provider no longer lists it). */
const modelWarning = computed(() => { const choice = record.value?.model; return choice !== undefined && 'model' in choice ? deprecatedText(chosenModel(choice, caps.value.value?.models ?? [])) : undefined; });
/**
 * The model the next turn will use, as the hub says (`chatModelWords`: "Auto → Nemotron" when it is chosen
 * automatically); until the hub answers, the chat's own choice in words; nothing when the hub hides model names.
 */
const modelWords = computed(() => chatModelWords(thread.model.value, caps.value.value?.models ?? []));
const modelText = computed(() => (thread.model.value?.shown === false ? '' : modelWords.value?.text ?? modelLabel(record.value?.model, caps.value.value?.models ?? [])));
/** An answer's quiet model tag: the models that wrote it, as the hub said (none when it hides model names). */
function answerTag(messages: readonly ChatMessage[]): { readonly text: string; readonly title: string } | undefined {
  const used = messages.map((m) => thread.answerModels.value.get(m.id)).find((models) => models !== undefined && models.length > 0);
  return answerModelWords(used, caps.value.value?.models ?? []);
}
/** The person owns this chat (its settings, title, archive and delete are theirs); false for a chat shared with them. */
const owned = computed(() => record.value === undefined || record.value.owner === me.value);
const agent = computed(() => (record.value === undefined ? 'Agent' : agentName(record.value.agent)));
/** How answers draw at the person's Detail level: grouped, with reasoning, dense. */
const shape = computed(() => detailShape(chat.viewPrefs.detail));
/**
 * The calendar day now: day separators ("Today", "Yesterday") change only when it does, so the clock's ticks don't
 * make the thread's rows again.
 */
const today = computed(() => dayStart(now.value));
/**
 * The clock for what is settled (a question's or a finished answer's "5m"): moves on every half minute, as the idle
 * clock does, so a running turn's 1-second tick redraws only what counts up.
 */
const settledNow = shallowRef(now.value);
watch(now, (time) => { if (time < settledNow.value || time - settledNow.value >= TICK.slow) { settledNow.value = time; } });
/** The rows, each kept as the same object while it shows the same messages (so a row that didn't change isn't redrawn). */
let keptItems: ThreadItem[] = [];
const items = computed(() => {
  keptItems = keepItems(keptItems, threadItems(thread.messages.value, me.value, today.value, { debug: props.debug, compactions: thread.compactions.value }));
  return keptItems;
});
/** The thread's messages by id, and each turn's question, for lookups while drawing. */
const messageIndex = computed(() => {
  const byId = new Map<MessageId, ChatMessage>();
  const asked = new Map<TurnId, ChatMessage>();
  for (const m of thread.messages.value) {
    byId.set(m.id, m);
    if (m.role === 'user' && !asked.has(m.turn)) { asked.set(m.turn, m); }
  }
  return { byId, asked };
});

// ── compaction ────────────────────────────────────────────────────────────────

/** The compaction opened from its line, read live from the thread (its line updates while it is open). */
const openedCompaction = ref<Compaction['id'] | undefined>(undefined);
const compactionShown = computed(() => thread.compactions.value.find((c) => c.id === openedCompaction.value));
const compactionOpen = computed({ get: () => openedCompaction.value !== undefined, set: (open: boolean) => { if (!open) { openedCompaction.value = undefined; compactionProblem.value = ''; } } });
const compactionProblem = ref('');
/** Compact now can run: nothing is answering, and messages came since the last compaction (the hub says so if not). */
const canCompact = computed(() => !thread.running.value && thread.messages.value.length > 0 && !thread.compacting.value);

async function undoCompaction(compaction: Compaction): Promise<void> {
  const outcome = await thread.undoCompaction(compaction.id);
  if (outcome.ok) { openedCompaction.value = undefined; toasts.ok('Compaction undone', 'The model reads the full messages again.'); } else { compactionProblem.value = outcome.problem; }
}

async function compactNow(): Promise<void> {
  const outcome = await thread.compactNow();
  if (!outcome.ok) { toasts.error("Couldn't compact", outcome.problem); }
}

/**
 * The earlier messages an answer covers: its turn's message took over from them while they were unanswered
 * (`ChatMessage.covers`), each with who wrote it, so the chat shows the answer is for them too.
 */
function coveredBy(turn: TurnId): Array<{ readonly id: string; readonly who: string; readonly excerpt: string }> {
  const { byId, asked } = messageIndex.value;
  return (asked.get(turn)?.covers ?? []).flatMap((id) => {
    const earlier = byId.get(id);
    return earlier === undefined ? [] : [{ id, who: nameOf(earlier.author), excerpt: clamp(messageText(earlier.parts), 60) }];
  });
}

/** A participant's name: you, the agent, or a person the chat is shared with (by name once read). */
function nameOf(actor: string): string {
  if (actor === me.value) { return auth.user.value?.name ?? 'You'; }
  const role = record.value?.participants.find((p) => p.actor === actor)?.role;
  if (role === 'agent') { return agent.value; }
  return thread.people.value.find((p) => p.actor === actor)?.name ?? 'Someone';
}

// ── runs and renderers ────────────────────────────────────────────────────────

/** Each turn's runs as they show: those of the turn, and those its messages list (made once per change, not per turn). */
const runsByTurn = computed(() => {
  const listed = new Map<RunId, Set<TurnId>>();
  for (const m of thread.messages.value) {
    for (const id of m.runs) { (listed.get(id) ?? listed.set(id, new Set()).get(id))?.add(m.turn); }
  }
  const byTurn = new Map<TurnId, RunView[]>();
  for (const run of thread.runs.value.values()) {
    const turns = new Set(listed.get(run.id));
    if (run.turn !== undefined) { turns.add(run.turn); }
    if (turns.size === 0) { continue; }
    const shown = thread.shown(run);
    for (const turn of turns) { (byTurn.get(turn) ?? byTurn.set(turn, []).get(turn))?.push(shown); }
  }
  return byTurn;
});
const NO_RUNS: readonly RunView[] = [];
function runsOfTurn(turn: TurnId): readonly RunView[] {
  return runsByTurn.value.get(turn) ?? NO_RUNS;
}

/**
 * The held-for-review banners, by turn: a system shows one only on the latest answer whose fns it refused, while the hub
 * says it still waits and the person hasn't dismissed it for that change.
 */
const held = computed(() => {
  const turns = [...new Set(items.value.flatMap((item) => (item.kind === 'answer' ? [item.turn] : [])))];
  return heldBanners(turns.map((turn) => ({ turn, runs: runsOfTurn(turn) })), caps.value.value?.systems, chat.viewPrefs.prefs.value.heldDismissed);
});
/** Dismiss a system's banner for what it waits on now, in every chat. */
function dismissHeld(system: SystemName): void {
  void chat.viewPrefs.dismissHeld(system, caps.value.value?.systems.find((one) => one.name === system)?.heldKey ?? '');
}

// the turn an agent is answering: a fn the person ran in the chat waits on no answer (its card shows it), so no pending answer
const liveTurn = computed(() => thread.answering.value);
const liveLine = computed(() => (liveTurn.value === undefined ? undefined : statusLine(runsOfTurn(liveTurn.value), now.value, STATUS_LINE, record.value?.agent)));
const hasAnswer = computed(() => liveTurn.value !== undefined && thread.messages.value.some((m) => m.turn === liveTurn.value && m.role === 'assistant'));

/** A run's renderer, with the session state fields its fn declared (the first draw loads them). */
function viewOf(run: RunView): RenderView<'fn'> | undefined {
  return chat.renderers.fnView(run, thread.stateOf(run.id));
}

/** The fns whose runs always show as their own card (`FnDecl.ungrouped`), never grouped or in the Dense line. */
const ungroupedFns = computed(() => new Set(caps.value.value?.ungrouped ?? []));
function ungroupedOf(run: RunView): boolean {
  return ungroupedFns.value.has(run.fn);
}

/** How a fn's finished runs look in the thread, as its system declared. */
function displayOf(run: RunView): Display {
  return caps.value.value?.display[run.fn] ?? 'card';
}

/** The runs that attached a diff: their call rows open and close with diffs (one remembered choice, `DIFF_KIND`). */
const diffRuns = computed(() => new Set(thread.messages.value.flatMap((m) => m.parts.flatMap((part) =>
  (part.type === 'attachment' && part.run !== undefined && isDiff(part.attachment, part.data) ? [part.run] : [])))));

/** A call row's kind: `diff` for a call that made a diff, else its fn's. */
function rowKind(id: RunId, fn: string | undefined): string {
  return diffRuns.value.has(id) ? DIFF_KIND : fnKind(fn ?? thread.runs.value.get(id)?.fn ?? '');
}

function toggleRun(id: RunId, collapsed: boolean): void {
  chat.collapse.set(id, collapsed, rowKind(id, undefined));
}

function collapseAll(messages: readonly ChatMessage[], collapsed: boolean): void {
  chat.collapse.setAll(messages.flatMap((m) => m.runs).map((id) => ({ key: id, kind: rowKind(id, undefined) })), collapsed);
}

// result cards open and close from the person's choices: a diff by "Show diffs" (summary only stays a line until
// opened, and opening one doesn't change the setting), any other card by its kind's last choice
provide(CARD_FOLDS, {
  foldOf: (card) => {
    const diffs = chat.viewPrefs.diffs;
    const own = chat.collapse.choice(card.key);
    if (card.kind === DIFF_KIND) {
      if (own !== undefined) { return own ? (diffs === 'summary' ? 'summary' : 'collapsed') : 'open'; }
      return diffs;
    }
    return chat.collapse.isFolded(card.key, card.kind, false) ? 'collapsed' : 'open';
  },
  toggle: (card, collapsed) => {
    if (card.kind === DIFF_KIND && chat.viewPrefs.diffs === 'summary') { chat.collapse.set(card.key, collapsed); return; }
    chat.collapse.set(card.key, collapsed, card.kind);
  },
});

/** Attachments already logged as drawn without their renderer, so each is logged once. */
const unrendered = new Set<string>();

function attachmentView(part: Extract<MessagePart, { type: 'attachment' }>): RenderView<'attachment'> | undefined {
  const view = chat.renderers.attachmentView(part);
  if (view === undefined) {
    // say why the card falls back to a plain view (the build failed to load, or the data doesn't fit its type)
    const reason = chat.renderers.attachmentMiss(part);
    const key = `${part.attachment}|${part.instance ?? ''}|${part.title}|${reason}`;
    if (reason !== 'loading' && !unrendered.has(key)) {
      unrendered.add(key);
      console.warn('chat.attachment.unrendered', { attachment: part.attachment, instance: part.instance, title: part.title, reason });
    }
  }
  return view;
}

provide(GIN_INPUTS, (type) => chat.renderers.inputView(type));
provide(INPUT_ANSWERS, threadInputAnswers(thread));
// eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- typescript-eslint cannot see the types of .vue modules; vue-tsc checks this against ValueEditorProps
provide(VALUE_EDITOR, GinValueView);
provide(ACCESS_INFO, { get multiUser() { return chat.access.multiUser.value; } });
// eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- typescript-eslint cannot see the types of .vue modules; vue-tsc checks this against ShareEditorProps
provide(SHARE_EDITOR, ShareEditor);
provide(RESULTS_HOST, chat.visuals);
provide(VISUALS, chat.visuals.source);
// widgets in the thread: their reads and actions run here as the person's runs, drill levels live in the URL (`level`),
// a result table can be made into a widget and a proposal changed by asking the agent
const levelQuery = useRouteQuery(ROUTES.session).text('level');
const askAgent: ThreadTableDeps['ask'] = async (text, send) => {
  if (!send) { composer.replace(text); composerBox.value?.focus(); return true; }
  const sent = await thread.send({ parts: [{ type: 'text', text }] });
  if (!sent) { toasts.error("Couldn't ask the agent", thread.problem.value); return false; }
  scroller.value?.toBottom();
  return true;
};
provide(TABLE_HOST, threadTableHost({ thread, data, levels: { get: () => levelQuery.value, set: (text) => { levelQuery.value = text; } }, ask: askAgent }));
// systems' result renderers ask the agent or wait on runs through the thread (the result view is provided app-wide)
// pictures go in this chat's composer, ready, with no upload ("Add to chat", a system's `attach`)
const imageChat: ImageChat = {
  session: props.session,
  attach: async (picture, options) => {
    try {
      const staged = await stagePicture(resources, composer, picture, options ?? {});
      if (staged) { composerBox.value?.focus(); } else { toasts.error("That isn't a picture the hub holds."); }
      return staged;
    } catch (error) {
      toasts.error("Couldn't add the picture", error instanceof Error ? error.message : undefined);
      return false;
    }
  },
  ask: (text, send) => askAgent(text, send),
  run: async (fn, args) => {
    const run = await thread.invoke(fn, args);
    if (run === undefined) { return { ok: false, problem: thread.problem.value || "Couldn't run that." }; }
    scroller.value?.toBottom();
    return settledRun(thread, run);
  },
};
provide(IMAGE_CHAT, imageChat);
const imageController = inject(IMAGE_CONTROLLER, undefined);
watch(() => props.session, (id) => { imageController?.seen(id); }, { immediate: true });

/** Mark up a staged picture: its marks go with it, drawn on a copy the model sees. */
async function markupFile(id: number): Promise<void> {
  const file = composer.uploads.items.value.find((f) => f.id === id);
  if (file?.preview === undefined || imageController === undefined) { return; }
  const marks = await imageController.openMarkup({ src: file.preview, name: file.name, mime: file.mime, where: 'composer', ...(file.uri === undefined ? {} : { uri: file.uri }) }, 'show', file.markup);
  if (marks !== undefined) { void composer.uploads.mark(id, marks); }
}

/** Whether this chat can take a picture of a web page (the web system's fn is offered to the person here). */
const canScreenshot = computed(() => caps.value.value?.invocations.some((offer) => offer.fn === SCREENSHOT_FN) === true);

/** "Screenshot a page": ask the address, take its picture as the person's run, mark it up, stage it with its marks. */
async function screenshotPage(): Promise<void> {
  if (imageController === undefined) { return; }
  if (await imageController.screenshot(props.session)) { composerBox.value?.focus(); }
}

/** A photo from the phone's camera: marked up first (Cancel drops it), then staged with its marks. */
async function takePhoto(file: File): Promise<void> {
  if (imageController === undefined) { composer.uploads.add([file]); return; }
  const src = URL.createObjectURL(file);
  let marks: Markup | undefined;
  try {
    marks = await imageController.openMarkup({ src, name: file.name === '' ? 'photo.jpg' : file.name, mime: file.type, where: 'composer' }, 'show');
  } finally {
    URL.revokeObjectURL(src);
  }
  if (marks === undefined) { return; }
  const [id] = composer.uploads.add([file]);
  if (id !== undefined && marks.shapes.length > 0) { void composer.uploads.mark(id, marks); }
  composerBox.value?.focus();
}
provide(CHAT_HOST, threadChatHost({ thread, data, ask: askAgent, navigate: (path) => { void router.push(path); }, attach: (picture, options) => imageChat.attach(picture, options) }));
void chat.access.load();

/** A budget raise is being saved. */
const raisingBudget = ref(false);
/** A held message's Send now or Cancel is under way. */
const holding = ref(false);

/** Send the held message now, or call it off ("Wait for these"). */
async function holdAction(action: 'now' | 'cancel'): Promise<void> {
  const waiting = thread.waitingMessage.value;
  if (waiting === undefined || holding.value) { return; }
  holding.value = true;
  try {
    await thread.hold(waiting.turn, action);
  } finally {
    holding.value = false;
  }
}
async function raiseBudget(ask: BudgetAsk, by: number): Promise<void> {
  raisingBudget.value = true;
  const raised = await thread.raiseBudget(ask, by);
  raisingBudget.value = false;
  if (raised) { toasts.ok('Budget raised. The run goes on.'); } else { toasts.error("Couldn't raise the budget", thread.problem.value); }
}

// ── messages ──────────────────────────────────────────────────────────────────

const commandName = (context: QualifiedName): string => caps.commandFor(context)?.name ?? localName(context);

function userActions(mine: boolean): MessageAction[] {
  return messageActions({ kind: 'user', mine }, thread.maySend.value);
}

/** The turn controls that can work on a turn: only the latest standing turn can be continued, retried or undone. */
function verbsOf(turn: TurnId | undefined): TurnVerb[] {
  if (turn === undefined) { return []; }
  // the hub's controls can lag a run that just started: nothing is undone while the thread runs
  return turnVerbs({
    last: turn === thread.lastTurn.value, undoable: thread.canUndo.value && !thread.running.value, continuable: thread.canContinue.value, asked: thread.turnMessage(turn) !== undefined,
    maySend: thread.maySend.value,
  });
}

function answerActions(turn: TurnId): MessageAction[] {
  // a branch is made by someone who may send here (not a viewer), from an answer that has finished
  const branchable = !(thread.running.value && turn === thread.lastTurn.value);
  return messageActions({ kind: 'answer', verbs: verbsOf(turn), branchable }, thread.maySend.value);
}

function quoteOf(message: ChatMessage): { author: string; excerpt: string } | undefined {
  if (message.replyTo === undefined) { return undefined; }
  const original = thread.messages.value.find((m) => m.id === message.replyTo);
  return { author: original === undefined ? 'Earlier message' : nameOf(original.author), excerpt: original === undefined ? '' : clamp(messageText(original.parts), 80) };
}

async function act(action: MessageAction, messages: readonly ChatMessage[]): Promise<void> {
  const first = messages[0];
  if (first === undefined) { return; }
  switch (action) {
    case 'copy': {
      const ok = await copyText(messages.map((m) => messageText(m.parts, m.citations)).join('\n\n'));
      if (!ok) { toasts.error("Couldn't copy"); }
      return;
    }
    case 'link': {
      const ok = await copyText(`${window.location.origin}/chat/${props.session}#m-${first.id}`);
      if (!ok) { toasts.error("Couldn't copy the link"); }
      return;
    }
    case 'reply': composer.setReply(first.id); composerBox.value?.focus(); return;
    case 'edit': {
      const mentions = first.parts.filter((p): p is MentionPart => p.type === 'mention').map((p): DraftMention => ({ type: 'mention', provider: p.provider, label: p.label, target: p.target }));
      composer.startEdit(first.id, messageText(first.parts), mentions);
      return;
    }
    case 'continue': await continueTurn(first.turn); return;
    case 'retry': retrying.value = first.turn; return;
    case 'undo': await undo(first.turn); return;
    case 'branch': await branchFrom(first.id); return;
    case 'details': emit('details', first.turn); return;
    case 'tree': emit('tree', first.turn); return;
    case 'crawl': await showCrawl(first.turn); return;
    case 'helpful': case 'unhelpful': await vote(first.turn, action === 'helpful' ? 'up' : 'down'); return;
  }
}

/** The context searches and crawls an answer's turn made, on the Context page's Search tab (the newest one opened). */
async function showCrawl(turn: TurnId | undefined): Promise<void> {
  if (turn === undefined) { return; }
  await contextInsight.loadTraces({ turn });
  const first = contextInsight.traces.value.value?.items[0];
  if (first === undefined) { toasts.ok('No context search or crawl', 'This answer used no context search or crawl. Test the question on the Context page’s Search tab.'); return; }
  await router.push(links.context({ tab: 'search', trace: first.id }));
}

/** A thumbs up or down on an answer: the context items it used get the vote (a down vote waits in their groups’ Review). */
async function vote(turn: TurnId | undefined, choice: 'up' | 'down'): Promise<void> {
  if (turn === undefined) { return; }
  const result = await contextInsight.vote(turn, choice);
  if (!result.ok) { toasts.error("Couldn't save that", result.problem); return; }
  const used = result.value.items.length;
  toasts.ok(choice === 'up' ? 'Thanks: marked helpful' : 'Marked not helpful', used === 0 ? 'It used no context items.' : `${String(used)} context ${used === 1 ? 'item it used' : 'items it used'} ${choice === 'up' ? 'count it' : 'wait in Review'}.`);
}

// ── branches ("Branch from here") ─────────────────────────────────────────────

/** The title of the chat this one was branched from, as the person may read it ("another chat" when they can't). */
const branchOf = computed(() => record.value?.branchOf);
const branchOfTitle = computed(() => { const from = branchOf.value; const title = from === undefined ? undefined : chat.titleOf(from); return title === undefined ? 'another chat' : `"${title}"`; });

/** A branch being made: the buttons that make one wait. */
const branching = ref(false);

/** Open a new branch, saying when its first message couldn't be sent there. */
async function openBranch(made: Outcome<Branched>, what: string): Promise<void> {
  if (!made.ok) { toasts.error(`Couldn't ${what}`, made.problem); return; }
  if (made.value.unsent !== undefined) { toasts.error('Branch made', made.value.unsent); } else { toasts.ok('Branch made', `"${made.value.session.title}" has the chat up to here. This chat is as it was.`); }
  await router.push(links.session(made.value.session.id));
}

/** Branch from an answer: a new chat with everything up to and including its turn. */
async function branchFrom(message: MessageId): Promise<void> {
  if (branching.value) { return; }
  branching.value = true;
  try {
    await openBranch(await chat.branch(props.session, message), 'branch from here');
  } finally {
    branching.value = false;
  }
}

/** Send the edit in a new branch, made from before the edited message: the old answers stay here. */
async function editInBranch(): Promise<void> {
  const editing = composer.editing.value;
  if (editing === undefined || branching.value) { return; }
  confirmingEdit.value = false;
  branching.value = true;
  try {
    await openBranch(await chat.branchEdit(props.session, thread.messages.value.find((m) => m.id === editing)), 'edit in a new branch');
  } finally {
    branching.value = false;
  }
}

/** Retry the turn in a new branch: its message sent again there, the turn kept here. */
async function retryInBranch(): Promise<void> {
  const turn = retrying.value;
  retrying.value = undefined;
  const message = turn === undefined ? undefined : thread.turnMessage(turn);
  if (message === undefined || branching.value) { return; }
  branching.value = true;
  try {
    await openBranch(await chat.branchRetry(props.session, message), 'retry in a new branch');
  } finally {
    branching.value = false;
  }
}

/** A Retry waiting for the person to confirm it: it undoes the turn, so it always asks first. */
const retrying = ref<TurnId | undefined>(undefined);
const confirmingRetry = computed({ get: () => retrying.value !== undefined, set: (open: boolean) => { if (!open) { retrying.value = undefined; } } });

async function retry(): Promise<void> {
  const turn = retrying.value;
  retrying.value = undefined;
  if (turn !== undefined && !(await thread.retry(turn))) { toasts.error("Couldn't retry", thread.problem.value); }
}

async function continueTurn(turn: TurnId): Promise<void> {
  if (!(await thread.continueTurn(turn))) { toasts.error("Couldn't continue", thread.problem.value); }
}

async function continueLast(): Promise<void> {
  if (!(await thread.continueLast())) { toasts.error("Couldn't continue", thread.problem.value); }
}

async function undo(turn: TurnId): Promise<void> {
  const report = await thread.undoTurn(turn);
  if (report === undefined) { toasts.error("Couldn't undo", thread.problem.value); return; }
  const undone = report.undone.length;
  const left = report.failed.length + report.notUndoable.length;
  const kept = keptCount(report);
  const body = [left > 0 ? `${left} couldn't be undone.` : '', kept > 0 ? `${kept} change${kept === 1 ? '' : 's'} by the variants stay${kept === 1 ? 's' : ''}.` : ''].filter((s) => s !== '').join(' ');
  toasts.push({
    tone: left > 0 ? 'warn' : 'ok', title: undone > 0 ? `Undid ${undone} change${undone === 1 ? '' : 's'}` : 'Turn undone',
    ...(body === '' ? {} : { body }),
    action: { label: 'Show note', run: () => { scroller.value?.toBottom(true); } },
  });
}

function quote(message: ChatMessage): void {
  if (message.replyTo !== undefined) { emit('message', message.replyTo); }
}

// ── mention cards ─────────────────────────────────────────────────────────────

const hovered = shallowRef<MentionPart | undefined>(undefined);
const hoverAnchor = ref<HTMLElement | null>(null);
const hoverOpen = ref(false);
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
const card = computed(() => (hovered.value === undefined ? undefined : chat.mentions.card(hovered.value.provider, hovered.value.target)));
const customCard = computed(() => (hovered.value === undefined ? undefined : chat.renderers.mentionView(hovered.value, card.value?.hover)));

/** The methods the hovered thing's type offers people. */
const hoverMethods = computed(() => {
  const provider = hovered.value?.provider;
  const of = caps.value.value?.mentions.find((m) => m.provider === provider)?.of;
  return methodsOf(caps.value.value?.methods ?? [], of);
});

/** Run a type method on the hovered thing: at once when it takes nothing else, else through its form. */
async function runMethod(method: MethodOffer): Promise<void> {
  const self = card.value?.hover?.value;
  if (self === undefined) { return; }
  hoverOpen.value = false;
  if (method.own !== undefined) {
    composer.openInvocation({ fn: method.fn, description: method.description, args: method.own }, self);
    return;
  }
  const run = await thread.invoke(method.fn, methodArgs({}, self));
  if (run === undefined) { toasts.error(`Couldn't ${method.label.toLowerCase()}`, thread.problem.value); return; }
  scroller.value?.toBottom();
}

function showCard(part: MentionPart, anchor: HTMLElement): void {
  clearTimeout(hoverTimer);
  hovered.value = part;
  hoverAnchor.value = anchor;
  hoverOpen.value = true;
  void chat.mentions.load(props.session, part.provider, part.target);
}
function keepCard(): void {
  clearTimeout(hoverTimer);
}
function hideCard(): void {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => { hoverOpen.value = false; }, 300);
}

function openLink(link: Link): void {
  hoverOpen.value = false;
  if ('resource' in link) { emit('resource', link.resource); return; }
  if ('run' in link) { emit('run', link.run); return; }
  if ('url' in link) {
    const href = safeHref(link.url);
    if (href !== undefined) { window.open(href, '_blank', 'noopener,noreferrer'); }
    return;
  }
  // a file a fn sent the person: kept as a resource of theirs, downloaded under its name
  if (link.uri !== undefined) {
    resources.pictureUrl(link.uri).then((url) => { downloadPicture(url, link.title); }, () => { toasts.error(`Couldn't download ${link.title}`); });
    return;
  }
  toasts.push({ title: link.title, body: "This file can't be downloaded from the chat." });
}

/** A link inside an answer: a path in this app goes there; a resource URI opens the viewer. */
function navigate(href: string): void {
  if (href.startsWith('/')) { void router.push(href); return; }
  const resource = ResourceUri.safeParse(href);
  if (resource.success && !/^https?:/.test(href)) { emit('resource', resource.data); }
}

// ── suggestions and starters ──────────────────────────────────────────────────

function useSuggestion(item: SuggestionItem, kind: 'context' | 'fn'): void {
  if (kind === 'fn') {
    const invocation = caps.invocation(item.name);
    if (invocation === undefined) { toasts.push({ title: `${item.label} can't be run by hand` }); return; }
    composer.openInvocation(invocation);
    return;
  }
  const command = caps.commandFor(item.name);
  if (command === undefined) { toasts.push({ title: `${item.label} has no command to add it` }); return; }
  composer.replace(`/${command.name} ${composer.text.value}`);
}

/** The fixed starters. The hub offers no questions of its own for a context yet, so its descriptions aren't used as starters. */
const starters: readonly Starter[] = [
  { key: 'g:plan', title: 'Plan a change with me', text: 'Help me plan a change. Ask me what you need to know first.', icon: 'sparkles' },
  { key: 'g:explain', title: 'Explain how something works', text: 'Explain how this works: ', icon: 'info' },
  { key: 'g:find', title: 'Find something in my files', text: 'Find where ', icon: 'search' },
  { key: 'g:fns', title: 'What can you do here?', text: 'What can you do in this chat? List the fns and context you can use.', icon: 'fn' },
];

/** The chat suggestions offered after the last answer, while nothing runs and the person may send. */
const offered = computed(() => (thread.running.value || !thread.maySend.value ? [] : thread.chatSuggestions.value));
/** One is the composer's placeholder; several are buttons under the answer. */
const oneSuggestion = computed(() => (offered.value.length === 1 ? offered.value[0] : undefined));

/**
 * Use a chat suggestion: send it as the person's message, as it is, or put it in the box to change first. Sending it
 * leaves the box alone: whatever the person typed there, and the message they were replying to, stay for later.
 */
async function useChatSuggestion(text: string, how: 'send' | 'fill'): Promise<void> {
  if (how === 'fill') { composer.replace(text); return; }
  scroller.value?.toBottom();
  if (!(await thread.send({ parts: [{ type: 'text', text }] }, "Couldn't send that suggestion."))) { toasts.error("Couldn't send", thread.problem.value); return; }
  scroller.value?.toBottom();
}

async function start(starter: Starter): Promise<void> {
  if (starter.text.endsWith(' ')) { composer.replace(starter.text); return; }
  composer.replace(starter.text);
  await send();
}

// ── composer ──────────────────────────────────────────────────────────────────

const picker = computed(() => ({
  open: composer.pickerOpen.value, kind: composer.cue.value?.kind, items: composer.pickerItems.value, active: composer.pickerActive.value, loading: composer.pickerLoading.value,
}));
const replyView = computed(() => {
  const id = composer.replyTo.value;
  const original = id === undefined ? undefined : thread.messages.value.find((m) => m.id === id);
  return original === undefined ? undefined : { author: nameOf(original.author), excerpt: clamp(messageText(original.parts), 90) };
});
const replyMessage = computed(() => thread.messages.value.find((m) => m.id === composer.replyTo.value));
// said under the box only when it isn't the usual answer (the session's agent, which the bar under it shows already)
const answerers = computed(() => { if (record.value === undefined) { return ''; } const who = whoAnswers(record.value, replyMessage.value, composer.replyAll.value, me.value, composer.text.value); return who.usual ? '' : who.text; });
const replyAllShown = computed(() => record.value?.addressedOnly === true || (record.value?.participants.filter((p) => p.role === 'agent').length ?? 0) > 1 || (record.value?.participants.filter((p) => p.role !== 'agent').length ?? 0) > 1);
/** The engine the hub's dictation role picked (the model, unless it says the browser), and how this browser runs it. */
const dictation = computed(() => caps.value.value?.dictation ?? { engine: 'model' as const });
const dictating = computed(() => dictationMode(dictation.value));
const voiceView = computed(() => ({
  available: voice !== undefined && caps.can.value.voice && voice.can(dictating.value), state: voice?.state.value ?? 'idle', startedAt: voice?.startedAt.value ?? 0,
  problem: voice?.problem.value ?? '', heard: voice?.heard.value ?? '',
}));
const tokens = computed(() => composer.mentions.value.map(mentionToken));

function flashNote(text: string): void {
  note.value = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { note.value = ''; }, 4_000);
}

/** An edit waiting for the person to confirm what it undoes. */
const confirmingEdit = ref(false);
const editTurns = computed(() => (composer.editing.value === undefined ? 0 : thread.turnsFrom(composer.editing.value).length));

// ── A/B compare ──────────────────────────────────────────────────────────────

/** The compare dialog, set up from the draft being written. */
const comparing = ref(false);
const startingCompare = ref(false);

/** Send the draft answered by the variants, and open the compare. */
async function startCompare(variants: CompareVariantInput[]): Promise<void> {
  startingCompare.value = true;
  const started = await chat.startCompare(props.session, variants);
  startingCompare.value = false;
  if (!started.ok) { toasts.error("Couldn't compare", started.problem); return; }
  comparing.value = false;
  scroller.value?.toBottom();
  emit('compare', started.value);
}

async function send(confirmed = false): Promise<void> {
  if (!confirmed && editTurns.value > 0) { confirmingEdit.value = true; return; }
  confirmingEdit.value = false;
  scroller.value?.toBottom();
  const result = await sendDraft(thread, composer, suggest);
  if (result.ok) { costWarning.clear(); }
  if (!result.ok) {
    if (result.problem !== '') { toasts.error("Couldn't send", result.problem); }
    return;
  }
  const { moved, undone } = result.value;
  if (moved > 0) { flashNote(`${moved} run${moved === 1 ? '' : 's'} moved to the background`); }
  if (undone !== undefined) { flashNote(`Undid ${undone.undone} change${undone.undone === 1 ? '' : 's'} and sent your edit`); }
  scroller.value?.toBottom();
}

function onInput(text: string, caret: number): void {
  composer.input(text, caret);
  suggest.update(text);
  costWarning.update(text, composer.uploads.items.value.length);
  thread.reportPresence({ typing: text !== '' });
}

function recall(): void {
  const mine = [...thread.messages.value].reverse().find((m) => m.role === 'user' && m.author === me.value);
  if (mine !== undefined) { void act('edit', [mine]); }
}

async function control(verb: ControlVerb, runs: readonly RunId[] | undefined): Promise<void> {
  if (!(await thread.control(verb, runs))) { toasts.error(verb === 'resume' ? "Couldn't resume" : "Couldn't stop", thread.problem.value); }
}

async function invoke(args: Json): Promise<void> {
  const invocation = composer.invoking.value;
  if (invocation === undefined) { return; }
  const run = await thread.invoke(invocation.fn, composer.invocationArgs(args));
  if (run === undefined) { toasts.error(`Couldn't run ${fnLabel(invocation.fn)}`, thread.problem.value); return; }
  composer.closeInvocation();
  scroller.value?.toBottom();
}

async function startVoice(): Promise<void> {
  await voice?.start(dictating.value, dictation.value.language);
}
async function stopVoice(): Promise<void> {
  const text = await voice?.stop();
  if (text !== undefined && text !== '') { composer.insert(text); }
}

function useDraftSuggestion(item: { kind: 'fn' | 'context'; name: QualifiedName }): void {
  useSuggestion({ name: item.name, label: item.kind === 'fn' ? fnLabel(item.name) : humanize(localName(item.name)), system: splitName(item.name).system, why: '', state: 'offered', score: undefined }, item.kind);
}

// ── approvals, questions and the header ───────────────────────────────────────

const approvals = computed<ApprovalView[]>(() => thread.approvals.value.map((a) => ({
  id: a.id, fn: a.fn, description: caps.invocation(a.fn)?.description ?? '', args: thread.runs.value.get(a.run)?.args, preview: a.preview, rememberable: isRememberable(a), ask: a.ask,
  subagent: a.subagent, raisedAt: a.createdAt, timeLeft: a.timeLeft, record: a,
})));
watch(() => thread.approvals.value.map((a) => a.run), (runs) => { for (const run of runs) { void thread.ensureRun(run); } }, { immediate: true });

async function decide(id: Parameters<typeof thread.approve>[0], approve: boolean, remember: Parameters<typeof thread.approve>[2], reason: string, answer: Json | undefined): Promise<void> {
  if (!(await thread.approve(id, approve, remember, reason, answer))) { toasts.error("Couldn't send your answer", thread.problem.value); }
}

const people = computed(() => (record.value?.participants ?? []).map((p) => ({ name: nameOf(p.actor), agent: p.role === 'agent' })));
const waiting = computed(() => thread.approvals.value.length + thread.handlers.value.length);
const systems = computed(() => {
  const all = caps.value.value?.systems ?? [];
  const used = record.value?.systems === 'all' || record.value === undefined ? all : all.filter((s) => record.value?.systems.includes(s.name) === true);
  return { total: used.length, offline: used.filter((s) => s.status !== 'connected').length };
});
const turnSpent = computed(() => (thread.liveTurn.value === undefined ? 0 : runsOfTurn(thread.liveTurn.value).reduce((sum, run) => sum + run.cost, 0)));
const meter = computed(() => budgetMeter(thread.limits.value, thread.spent.value, thread.spentSince.value, turnSpent.value));

function header(action: HeaderAction): void {
  switch (action) {
    case 'tree': if (thread.lastTurn.value !== undefined) { emit('tree', thread.lastTurn.value); } return;
    case 'undo': if (thread.lastTurn.value !== undefined) { void undo(thread.lastTurn.value); } return;
    case 'settings': emit('panel', 'settings'); return;
    case 'people': emit('panel', 'people'); return;
    case 'shortcuts': emit('shortcuts'); return;
    case 'archive': void archive(); return;
    case 'delete': emit('remove'); return;
    case 'export': emit('export'); return;
    case 'debug': emit('debug', !props.debug); return;
    case 'compact': void compactNow(); return;
    case 'rename': return;
  }
}

/** The agents the meta row's menu offers, the current one first. */
const agents = computed(() => agentOptions(caps.value.value?.agents ?? [], record.value?.agent));

async function switchAgent(fn: QualifiedName): Promise<void> {
  if (await thread.update({ agent: fn })) { toasts.ok(`${agentName(fn)} answers from now on`); } else { toasts.error("Couldn't switch agents", thread.problem.value); }
}

async function setFnMode(fnMode: ChatFnMode): Promise<void> {
  if (await thread.update({ fnMode })) { toasts.ok(FN_MODE_WORDS[fnMode].label, FN_MODE_WORDS[fnMode].about); } else { toasts.error("Couldn't change what the agent may do", thread.problem.value); }
}

async function rename(title: string): Promise<void> {
  if (!(await thread.update({ title }))) { toasts.error("Couldn't rename", thread.problem.value); }
}

async function archive(): Promise<void> {
  const archived = !(record.value?.archived ?? false);
  if (await thread.update({ archived })) { toasts.ok(archived ? 'Archived' : 'Restored'); } else { toasts.error("Couldn't change that", thread.problem.value); }
}

const failedReason = computed(() => {
  // the latest standing turn's own answer: a turn cancelled before its agent wrote has none, and no older reason is its
  const last = [...thread.messages.value].reverse().find((m) => m.role === 'assistant' && m.turn === thread.lastTurn.value);
  return last?.status === 'failed' ? failureReason(last.parts) : '';
});

/** What the foot-of-thread notice's turn, the latest that stands, can do. */
const lastVerbs = computed(() => verbsOf(thread.lastTurn.value));

// ── limits ──────────────────────────────────────────────────────────────────────

const isAdmin = computed(() => auth.user.value?.role === 'admin');
/** The limit the last turn stopped at, with the most this person may raise it to (`LimitNotice`). */
const lastLimit = computed(() => {
  const hit = thread.controls.value?.lastLimit;
  return hit === undefined ? undefined : withCeiling(hit, limits.effective.value, isAdmin.value);
});
/** Only the chat's owner (or an admin) raises its limits; others see who can and may ask for more. */
const mayChangeLast = computed(() => lastLimit.value !== undefined && mayChangeLimit(lastLimit.value, { admin: isAdmin.value, sends: thread.role.value === 'owner' }));
onMounted(() => { if (limits.view.value === undefined) { void limits.load(); } });

/** Change the limit the last turn stopped at, and carry on when asked (Continue with more, Save and continue). */
async function applyLimit(choice: LimitChoice): Promise<void> {
  const hit = lastLimit.value;
  if (hit === undefined) { return; }
  const outcome = await limits.change({ kind: hit.kind, value: choice.value, for: choice.for, session: thread.id, ...(hit.where.turn === undefined ? {} : { turn: hit.where.turn }), carryOn: choice.carryOn });
  if (outcome.ok) { toasts.ok(outcome.value.message); } else { toasts.error("Couldn't change the limit", limits.changing.problem.value); }
}

/** This is a subagent's chat: its status bar shows and raises the subagent's own limits. */
const inSubagent = computed(() => record.value?.subagent !== undefined && record.value.subagentOf !== undefined);
/** A turn limit's kind as the subagent's. */
const SUBAGENT_KINDS = { 'turn-time': 'subagent-time', 'turn-cost': 'subagent-cost', 'turn-steps': 'subagent-steps' } as const;
/** The steps the turn going now has taken: the model calls its fn calls came from. */
const turnSteps = computed(() => {
  const turn = thread.liveTurn.value;
  return new Set([...thread.runs.value.values()].flatMap((run) => (run.turn === turn && run.llmCall !== undefined ? [run.llmCall] : []))).size;
});
/** When the turn going now started: its message's time. */
const turnStarted = computed(() => {
  const turn = thread.liveTurn.value;
  return turn === undefined ? undefined : thread.messages.value.find((m) => m.turn === turn)?.createdAt;
});

/** Raise the running turn's limit (it goes on with it), or set the chat's own from now on. */
async function raiseTurnLimit(kind: 'turn-time' | 'turn-cost' | 'turn-steps', value: number, scope: 'once' | 'always'): Promise<void> {
  const turn = thread.lastTurn.value;
  // in a subagent's chat its own limits change (its card and its result follow), within the subagent ceilings
  const call = record.value?.subagentOf;
  const body = inSubagent.value && call !== undefined
    ? { kind: SUBAGENT_KINDS[kind], value, for: 'once' as const, run: call }
    : { kind, value, for: scope, session: thread.id, ...(turn === undefined ? {} : { turn }) };
  const outcome = await limits.change(body);
  if (outcome.ok) { toasts.ok(outcome.value.message); void thread.loadLimits(); } else { toasts.error("Couldn't change the limit", limits.changing.problem.value); }
}

/** A subagent's chat: tell it to stop calling fns and answer with what it has (it reads it at its next step). */
async function wrapUp(): Promise<void> {
  if (!(await thread.send({ parts: [{ type: 'text', text: 'Wrap up now: stop calling fns and answer with what you have found so far.' }] }))) { toasts.error("Couldn't tell it", thread.problem.value); }
}

async function requestLimit(): Promise<void> {
  const hit = lastLimit.value;
  if (hit === undefined) { return; }
  const outcome = await limits.request(hit);
  if (outcome.ok) { toasts.ok('Asked for more', outcome.value.asked === 1 ? 'An admin was told.' : `${String(outcome.value.asked)} admins were told.`); } else { toasts.error("Couldn't ask", limits.changing.problem.value); }
}

// ── citations ─────────────────────────────────────────────────────────────────

/** How long a cited run's card stays lit after "Show in result". */
const CITE_FLASH = 1600;
/** The run a cite's "Show in result" asked for last: the answer whose group holds it opens that group. */
const revealing = ref<{ run: RunId; at: number } | undefined>(undefined);
let citeTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * A cite's "Show in result": its run's card opens (and the group it is folded into), comes into view and lights up.
 * A run with no card on screen (an older turn not loaded, or a fn whose runs show no card) opens in the run panel.
 */
function showRun(run: RunId): void {
  chat.collapse.set(run, false);
  revealing.value = { run, at: Date.now() };
  void nextTick(() => {
    requestAnimationFrame(() => {
      if (scroller.value?.reveal(`r-${run}`) !== true) { emit('run', run); return; }
      const card = document.getElementById(`r-${run}`);
      if (card === null) { return; }
      card.classList.remove('cite-target');
      // read its box, so the light starts over when it is lit again
      card.getBoundingClientRect();
      card.classList.add('cite-target');
      clearTimeout(citeTimer);
      citeTimer = setTimeout(() => { card.classList.remove('cite-target'); }, CITE_FLASH);
    });
  });
}

function retryLast(): void {
  retrying.value = thread.lastTurn.value;
}

// ── lifecycle ─────────────────────────────────────────────────────────────────

const dropping = ref(false);
function onDrop(event: DragEvent): void {
  dropping.value = false;
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length > 0 && caps.can.value.upload) { composer.uploads.add(files); }
}

watch(() => [props.flash, thread.status.value] as const, ([id, status]) => {
  if (id === undefined || status !== 'ready') { return; }
  requestAnimationFrame(() => {
    if (scroller.value?.reveal(`m-${id}`) === false && thread.hasOlder.value) { void thread.loadOlder(); }
  });
}, { immediate: true });

onMounted(() => {
  void chat.open(props.session).then(() => {
    if (props.flash === undefined) { scroller.value?.toBottom(); }
  });
});
onBeforeUnmount(() => {
  clearTimeout(noteTimer);
  clearTimeout(hoverTimer);
  clearTimeout(citeTimer);
});

// ── rows ──────────────────────────────────────────────────────────────────────
// Every row's props are made here, in one computed, and each row's are kept as the same object while they hold the
// same (`Kept`). The thread draws a row with `v-memo` on that object, so a token or a clock tick redraws only the rows
// whose props changed (the streaming answer, what counts up), never the settled ones above them. The functions rows
// call are made once, never inline in the template, so they stay the same too.

const runsOfMessage = (m: ChatMessage): readonly RunView[] => thread.runsOf(m);
const liveOfMessage = (m: ChatMessage): ReturnType<typeof thread.liveOf> => thread.liveOf(m);
const citesOfMessage = (m: ChatMessage): ReturnType<typeof thread.citesOf> => thread.citesOf(m);
const runOfId = (id: RunId): RunView | undefined => thread.runs.value.get(id);
const collapsedRun = (run: RunView): boolean => chat.collapse.isCollapsed(run, rowKind(run.id, run.fn));
const groupStarts = (fallback: boolean): boolean => chat.collapse.groupStarts(fallback);
const USER_ACTIONS: readonly MessageAction[] = userActions(false);
const MY_ACTIONS: readonly MessageAction[] = userActions(true);
const NO_HELD: readonly HeldSystem[] = [];

/** Whether one of these runs is still going (its card counts up each second). */
function going(runs: readonly RunId[]): boolean {
  return runs.some((id) => { const run = thread.runs.value.get(id); return run !== undefined && !isSettled(run.status); });
}

type AnswerItem = Extract<ThreadItem, { kind: 'answer' }>;
type UserItem = Extract<ThreadItem, { kind: 'user' }>;
type AnswerRow = { readonly covers: ReturnType<typeof coveredBy>; readonly answer: InstanceType<typeof AssistantAnswer>['$props'] };
type UserRow = InstanceType<typeof UserMessage>['$props'];

/** An answer row's props: the words it covers, and the answer's. */
function makeAnswerRow(item: AnswerItem): AnswerRow {
  // the answer of the turn going now counts up (its status line), as does one with a run still going
  const fast = item.streaming || item.turn === thread.liveTurn.value || going(item.messages.flatMap((m) => m.runs));
  return {
    covers: coveredBy(item.turn),
    answer: {
      messages: item.messages, authorName: nameOf(item.author), now: fast ? now.value : settledNow.value, streaming: item.streaming, failed: item.failed,
      runsOf: runsOfMessage, liveOf: liveOfMessage, collapsed: collapsedRun, viewOf, displayOf, ungroupedOf, attachmentView,
      actions: answerActions(item.turn), flash: item.messages.some((m) => m.id === props.flash),
      statusLine: item.turn === liveTurn.value ? liveLine.value : undefined, navigate, grouped: shape.value.grouped,
      citesOf: citesOfMessage, runOf: runOfId, reveal: revealing.value, canReview: isAdmin.value, held: held.value.get(item.turn) ?? NO_HELD,
      groupStarts, hideReasoning: !shape.value.reasoning, dense: shape.value.dense, denseSheet: phone.value,
      denseOpen: chat.viewPrefs.denseOpen(item.key), modelTag: answerTag(item.messages),
    },
  };
}

/** A question row's props. */
function makeUserRow(item: UserItem): UserRow {
  return {
    message: item.message, mine: item.mine, authorName: nameOf(item.message.author), now: going(item.message.runs) ? now.value : settledNow.value, commandName,
    suggestions: messageSuggestions(item.message, record.value), actions: item.mine ? MY_ACTIONS : USER_ACTIONS, quote: quoteOf(item.message),
    flash: props.flash === item.message.id, runs: thread.runsOf(item.message), viewOf, collapsed: collapsedRun, carried: item.carried,
    attachmentView, hidden: item.hidden,
  };
}

const keptAnswers = new Kept<AnswerRow>();
const keptQuestions = new Kept<UserRow>();
/** Each answer's and question's props by row key, kept while the same (the other rows are drawn every time). */
const rowProps = computed(() => {
  const answers = new Map<string, AnswerRow>();
  const questions = new Map<string, UserRow>();
  for (const item of items.value) {
    if (item.kind === 'answer') { answers.set(item.key, keptAnswers.keep(item.key, makeAnswerRow(item))); }
    if (item.kind === 'user') { questions.set(item.key, keptQuestions.keep(item.key, makeUserRow(item))); }
  }
  keptAnswers.retain(new Set(answers.keys()));
  keptQuestions.retain(new Set(questions.keys()));
  return { answers, questions };
});
/** What a row is drawn from, for `v-memo`: its kept props (a fresh object for rows drawn every time). */
const rowMemo = (item: ThreadItem): unknown => rowProps.value.answers.get(item.key) ?? rowProps.value.questions.get(item.key) ?? {};
const answerRow = (item: AnswerItem): AnswerRow => rowProps.value.answers.get(item.key) ?? makeAnswerRow(item);
const userRow = (item: UserItem): UserRow => rowProps.value.questions.get(item.key) ?? makeUserRow(item);

defineExpose({ focusComposer: () => { composerBox.value?.focus(); } });
</script>

<template>
  <div class="pane" :class="{ dropping, subagent: record?.subagent !== undefined && record.subagentOf !== undefined, branched: record?.branchOf !== undefined }" data-testid="thread-pane" @dragover.prevent="dropping = caps.can.value.upload" @dragleave.self="dropping = false" @drop.prevent="onDrop">
    <ChatHeader
      :title="record?.title ?? ''" :status="record?.status" :people="people" :compact="compact" :can-undo="thread.canUndo.value && thread.maySend.value" :owner="owned" :has-turn="thread.lastTurn.value !== undefined"
      :archived="record?.archived ?? false" :waiting="waiting" :nav="nav" :stale="thread.stale.value" :debug="debug" :can-compact="canCompact" @sessions="emit('sessions')" @nav="emit('nav')" @rename="rename" @action="header"
    />
    <SubagentBar v-if="record?.subagent !== undefined && record.subagentOf !== undefined" :call="record.subagentOf" :parent="record.subagent.chat" :working="thread.running.value" :now="now" @wrap-up="wrapUp" />

    <div v-if="record?.branchOf !== undefined" class="branch-of" data-testid="branch-of">
      <UiIcon name="branch" :size="14" />
      <span>Branched from <RouterLink :to="record.branchAt === undefined ? links.session(record.branchOf) : links.message(record.branchOf, record.branchAt)" data-testid="branch-of-link">{{ branchOfTitle }}</RouterLink>, which is as it was.</span>
    </div>

    <div v-if="thread.status.value === 'loading' && thread.messages.value.length === 0" class="loading" data-testid="thread-loading" aria-busy="true">
      <div v-for="n in 4" :key="n" class="ghost" :class="{ right: n % 2 === 1 }"><UiSkeleton shape="lines" :lines="n % 2 === 1 ? 1 : 3" /></div>
    </div>
    <UiEmpty v-else-if="thread.status.value === 'error'" class="error" icon="warning" tone="danger" title="This chat didn't open" :body="thread.problem.value" data-testid="thread-error">
      <template #actions><UiButton variant="primary" icon="refresh" @click="thread.open()">Try again</UiButton></template>
    </UiEmpty>
    <ChatScroller
      v-else ref="scroller" class="thread" :items="items" :memo="rowMemo" :has-older="thread.hasOlder.value" :loading-older="thread.loadingOlder.value" :beginning="thread.beginning.value && items[0]?.kind !== 'day'"
      @older="thread.loadOlder()"
    >
      <template #empty>
        <Starters :starters="starters" :agent="agent" @pick="start" />
      </template>
      <template #item="{ item }">
        <div v-if="item.kind === 'day'" class="day" role="separator" data-testid="day-separator"><span>{{ item.label }}</span></div>
        <CacheMissRule v-else-if="item.kind === 'cache-miss'" :at="item.at" :now="settledNow" />
        <CompactionRule v-else-if="item.kind === 'compaction'" :compaction="item.compaction" @open="openedCompaction = $event.id" />
        <template v-else-if="item.kind === 'user'">
          <UserMessage
            v-bind="userRow(item)"
            @action="act($event, [item.message])" @quote="quote(item.message)" @mention-hover="showCard" @mention-leave="hideCard" @mention-open="showCard"
            @suggestion="useSuggestion" @run="emit('run', $event)" @run-toggle="(id, collapsed) => toggleRun(id, collapsed)" @background="thread.toBackground($event)" @link="openLink"
          />
          <button
            v-if="item.message.compared" type="button" class="compared" :data-testid="`compared-${item.message.turn}`"
            @click="emit('compare', item.message.turn)"
          >
            <UiIcon name="columns" :size="14" /><span>Compared answers</span><span class="open">Open</span>
          </button>
        </template>
        <template v-else-if="item.kind === 'answer'">
          <p v-if="answerRow(item).covers.length > 0" class="covers" data-testid="answer-covers">
            Also answers {{ answerRow(item).covers.map((one) => `${one.who}: “${one.excerpt}”`).join('; ') }}
          </p>
          <AssistantAnswer
            v-bind="answerRow(item).answer" @action="act($event, item.messages)"
            @run-open="emit('run', $event)" @run-toggle="(id, collapsed) => toggleRun(id, collapsed)"
            @collapse-all="(collapsed) => collapseAll(item.messages, collapsed)" @background="thread.toBackground($event)" @tree="emit('tree', item.turn)"
            @link="openLink" @show-run="showRun"
            @group-toggle="(collapsed: boolean) => void chat.viewPrefs.setCards([GROUP_KIND], collapsed ? 'collapsed' : 'open')"
            @dense-toggle="(open: boolean) => chat.viewPrefs.setDenseOpen(item.key, open)"
            @dismiss-held="dismissHeld"
          />
        </template>
        <ReceivedRow
          v-else-if="item.kind === 'received'" :message="item.message" :now="settledNow" :flash="flash === item.message.id"
          :collapsed="chat.collapse.isFolded(item.key, RECEIVED_CARD_KIND, true)" @toggle="(collapsed) => chat.collapse.set(item.key, collapsed, RECEIVED_CARD_KIND)"
        />
        <SettingsChangeRow
          v-else-if="item.message.parts.some((part) => part.type === 'settings-change')" :message="item.message" :flash="flash === item.message.id"
          :who="item.message.author === me ? '' : nameOf(item.message.author)" :models-shown="modelVisibility.shown.value"
        />
        <NoteRow v-else :message="item.message" :undone="item.undone" :flash="flash === item.message.id" />
      </template>
      <template #foot>
        <PendingMessage v-if="thread.pending.value" :parts="thread.pending.value.parts" :command-name="commandName" :queued="connection.down.value" />
        <PendingAnswer v-if="liveTurn !== undefined && !hasAnswer && liveLine" :author-name="agent" :line="liveLine" @tree="liveTurn && emit('tree', liveTurn)" />
        <TurnNotice
          v-if="(thread.failures.value > 0 || lastVerbs.includes('continue')) && !thread.running.value" :reason="failedReason" :failures="thread.failures.value"
          :continuable="lastVerbs.includes('continue')" :retryable="lastVerbs.includes('retry')"
          :limit="lastLimit" :may-change="mayChangeLast" :admin="isAdmin" :busy="limits.changing.busy.value" @apply="applyLimit" @request="requestLimit"
          @retry="retryLast" @continue="continueLast" @fresh="emit('newChat')"
        />
        <ChatSuggestions v-if="offered.length > 1" :texts="offered" :disabled="thread.sending.value" @pick="useChatSuggestion($event, 'send')" />
        <p v-if="thread.typing.value.length > 0" class="typing-others" data-testid="others-typing">{{ thread.typing.value.length === 1 ? `${nameOf(thread.typing.value[0]?.user ?? '')} is typing…` : 'Several people are typing…' }}</p>
      </template>
    </ChatScroller>

    <div class="dock">
      <div class="dock-inner">
        <WaitingMessageBar v-if="thread.waitingMessage.value" :message="thread.waitingMessage.value" :runs="thread.runs.value" :busy="holding" @now="holdAction('now')" @cancel="holdAction('cancel')" />
        <BackgroundStrip
          :runs="thread.background.value" :now="now" :compact="compact || narrow" :wait="thread.maySend.value ? thread.waitForBackground.value : undefined"
          @open="showRun" @update:wait="thread.waitForBackground.value = $event"
        />
        <ApprovalTray v-if="thread.maySend.value" :items="approvals" @decide="decide" @decide-all="(ids, approve, remember) => thread.approveAll(ids, approve, remember)" />
        <BudgetCard
          v-for="ask in thread.budgets.value" :key="ask.budget.id" :ask="ask" :fn="thread.runs.value.get(ask.run)?.fn ?? 'hub/run'"
          :can-raise="auth.user.value?.role === 'admin'" :busy="raisingBudget" @raise="raiseBudget(ask, $event)" @leave="thread.leaveBudget(ask)"
        />
        <HandlerCard
          v-for="call in thread.handlers.value" :key="call.id" :call="call" :fn="thread.runs.value.get(call.run)?.fn ?? 'hub/run'"
          @answer="thread.answer(call.id, $event)"
        />
        <InvocationForm v-if="composer.invoking.value" :invocation="composer.invoking.value" :busy="false" @submit="invoke" @cancel="composer.closeInvocation()" />
        <DraftSuggestions :items="suggest.items.value" @use="useDraftSuggestion" />
        <p v-if="!thread.maySend.value" class="read-only" data-testid="read-only">
          {{ record === undefined ? 'This chat' : nameOf(record.owner) }} shared this chat with you to read. You see it live, but can't send in it.
        </p>
        <Composer
          v-else ref="composerBox" :text="composer.text.value" :caret-request="composer.caretRequest.value" :placeholder="record?.subagent !== undefined && !thread.running.value ? STOPPED_SUBAGENT_PLACEHOLDER : placeholderFor(caps.value.value, compact || narrow)"
          :tokens="tokens" :can-send="composer.canSend.value" :sending="thread.sending.value" :running="thread.running.value" :paused="thread.paused.value"
          :stopping="thread.stopping.value" :controls="thread.controls.value" :picker="picker" :hint="composer.hint.value" :files="composer.uploads.items.value"
          :reply="replyView" :editing="composer.editing.value !== undefined" :reply-all="{ shown: replyAllShown, on: composer.replyAll.value }" :answerers="answerers"
          :can-attach="caps.can.value.upload" :voice="voiceView" :now="now" :touch="touch" :note="note" :can-mark="imageController !== undefined" :can-screenshot="canScreenshot"
          :suggestion="oneSuggestion" :cost-warning="costWarning.shown.value" @suggestion="useChatSuggestion" @dismiss-cost="costWarning.dismiss()"
          @input="onInput" @caret="composer.moveCaret($event)" @send="send()" @control="control"
          @picker-move="composer.movePicker($event)" @picker-hover="composer.pickerActive.value = $event" @pick="composer.pick($event)" @picker-dismiss="composer.dismissPicker()"
          @attach="composer.uploads.add($event)" @remove-file="composer.uploads.remove($event)" @retry-file="composer.uploads.retry($event)"
          @markup-file="markupFile" @photo="takePhoto" @screenshot="screenshotPage"
          @clear-reply="composer.setReply(undefined)" @cancel-edit="composer.cancelEdit()" @reply-all="composer.replyAll.value = $event"
          @voice-start="startVoice" @voice-stop="stopVoice" @voice-cancel="voice?.cancel()" @voice-dismiss="voice?.dismiss()" @recall="recall"
          @focus="(focused) => thread.reportPresence({ typing: focused && composer.text.value !== '' })"
        />
        <ComposerMeta
          v-if="thread.maySend.value" :owner="owned" :agent="agent" :agents="agents" :model="modelText" :model-title="modelWords?.title ?? ''" :model-warning="modelWarning" :systems="systems" :background="thread.background.value.length" :spent="thread.spent.value" :meter="meter" :cost="thread.cost.value" :compact="compact || narrow"
          :fn-mode="record?.fnMode ?? DEFAULT_FN_MODE" @fn-mode="setFnMode"
          @compare="comparing = true" @settings="emit('panel', 'settings')" @model="emit('panel', 'model')" @agent="switchAgent" @background="thread.background.value[0] && emit('run', thread.background.value[0].id)"
        >
          <template #limits>
            <TurnLimitsChip
              :limits="thread.limits.value?.turn" :from="thread.limits.value?.turnFrom" :running="thread.running.value" :started-at="turnStarted" :spent="turnSpent" :steps="turnSteps" :now="now"
              :ceilings="isAdmin ? undefined : inSubagent ? limits.settings.value.subagent.ceilings : limits.settings.value.turn.ceilings" :env-of="inSubagent ? 'subagent' : 'turn'" :keepable="!inSubagent" :may-change="isAdmin || thread.role.value === 'owner'" :compact="compact || narrow" :busy="limits.changing.busy.value" @raise="raiseTurnLimit"
            />
          </template>
        </ComposerMeta>
      </div>
    </div>

    <ConfirmDialog
      v-model:open="confirmingEdit" title="Send your edit?" confirm="Undo and send" :danger="false" data-testid="confirm-edit" alternative="Edit in a new branch" :busy="branching"
      :body="`Undo and send undoes ${editTurns === 1 ? 'the turn' : `${editTurns} turns`} from that message on, then sends your edit. Changes a fn made can't always be undone; the note after says what stayed. Edit in a new branch keeps this chat as it is and sends your edit in a new chat with everything before that message.`"
      @confirm="send(true)" @alternative="editInBranch"
    />

    <ConfirmDialog
      v-model:open="confirmingRetry" title="Retry this turn?" confirm="Undo and retry" data-testid="confirm-retry" alternative="Retry in a new branch" :busy="branching"
      body="Undo and retry undoes this turn and starts it again: what its fns changed is undone where they can, the agent forgets the turn, and your message is sent again. The note after says anything that stayed. Retry in a new branch keeps this chat as it is and sends your message again in a new chat with everything before this turn."
      @confirm="retry" @alternative="retryInBranch"
    />

    <CompactionDialog
      v-model:open="compactionOpen" :compaction="compactionShown" :in-force="compactionShown !== undefined && thread.compactionInForce.value?.id === compactionShown.id"
      :busy="thread.compacting.value" :problem="compactionProblem" @undo="undoCompaction"
    />

    <CompareDialog
      v-if="record" v-model:open="comparing" :session="record" :models="caps.value.value?.models ?? []" :agents="caps.value.value?.agents ?? []" :systems="caps.value.value?.systems ?? []" :draft="composer.text.value"
      :budget="thread.limits.value?.turn.cost" :busy="startingCompare" :phone="compact || narrow" @start="startCompare"
    />

    <UiPopover v-model:open="hoverOpen" :anchor="hoverAnchor" side="top" align="start" label="Mention" :take-focus="false">
      <div @mouseenter="keepCard" @mouseleave="hideCard">
        <HoverCard
          v-if="hovered && card" :label="hovered.label" :hover="card.hover" :loading="card.loading" :problem="card.problem" :custom="customCard"
          :methods="hoverMethods" @open="card.hover?.open && openLink(card.hover.open)" @method="runMethod"
        />
      </div>
    </UiPopover>
  </div>
</template>

<style scoped>
/* a size container, so the composer's height can follow the thread's (cqh) */
.pane { position: relative; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; height: 100%; min-width: 0; min-height: 0; container: thread / size; }
/* a subagent's chat: its bar sits under the header */
.pane.subagent, .pane.branched { grid-template-rows: auto auto minmax(0, 1fr) auto; }
.pane.dropping::after {
  content: 'Drop files to attach'; position: absolute; inset: var(--space-3); display: grid; place-items: center; border: 2px dashed var(--accent);
  border-radius: var(--radius-xl); background: color-mix(in oklch, var(--accent-soft) 70%, transparent); color: var(--accent); font-weight: var(--weight-strong);
  pointer-events: none; z-index: var(--z-sticky);
}
.thread { min-height: 0; }
.branch-of { display: flex; align-items: center; gap: var(--space-2); width: 100%; max-width: calc(var(--readable) + 120px); margin: 0 auto; padding: var(--space-2) var(--space-5); color: var(--text-dim); font-size: var(--text-sm); }
.branch-of a { color: inherit; text-decoration: underline; }
.loading { display: grid; align-content: end; gap: var(--space-5); width: 100%; max-width: calc(var(--readable) + 120px); margin: 0 auto; padding: var(--space-5); overflow: hidden; }
.ghost { width: min(70%, 520px); }
.ghost.right { justify-self: end; width: min(45%, 320px); }
.error { align-self: center; }
.day { display: flex; align-items: center; gap: var(--space-3); color: var(--text-faint); font-size: var(--text-xs); font-weight: var(--weight-medium); }
.day::before, .day::after { content: ''; flex: 1; height: 1px; background: var(--border); }
.compared {
  display: flex; width: fit-content; align-items: center; gap: var(--space-2); margin: var(--space-1) 0 0 auto; padding: var(--space-1) var(--space-3);
  border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim); font: inherit; font-size: var(--text-sm); cursor: pointer;
  transition: border-color var(--fast) var(--ease), color var(--fast) var(--ease);
}
.compared:hover { border-color: var(--accent); color: var(--accent); }
.compared .open { color: var(--accent); font-weight: var(--weight-medium); }
.typing-others { margin: 0; padding: 0 var(--space-2); color: var(--text-faint); font-size: var(--text-sm); font-style: italic; }
.dock { padding: 0 var(--space-5) max(var(--space-3), var(--safe-bottom)); background: linear-gradient(to bottom, transparent, var(--bg) var(--space-3)); }
.dock-inner { display: grid; gap: var(--space-2); width: 100%; max-width: calc(var(--readable) + 120px - 2 * var(--space-5)); margin: 0 auto; }
.covers { margin: 0 0 calc(-1 * var(--space-2)); color: var(--text-faint); font-size: var(--text-xs); }
.read-only { margin: 0; padding: var(--space-3) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-md); color: var(--text-faint); font-size: var(--text-sm); text-align: center; }
@media (max-width: 759.98px) { .dock { padding: 0 var(--space-2) max(var(--space-2), var(--safe-bottom)); } .loading { padding: var(--space-3); } }
</style>
