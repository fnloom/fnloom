<script setup lang="ts">
/**
 * One agent's answer to one turn as one bubble with one avatar and one time, its pieces in exactly the order the model
 * produced them (`answerPieces`): reasoning, words and the fns it ran (as cards, in call order; a stretch of calls, with the reasoning between
 * them, collapses into one section, `RunGroup`, when grouping is on), with what the fns
 * attached after them. Each stretch of reasoning sits collapsed where it happened (reasoning next to reasoning, with no
 * call that shows, words or card between, is one block: `mergeReasoning`), shimmering while it streams. Text
 * renders as markdown as it arrives, with one soft caret while streaming. Attachments draw through their system's renderer, links as cards. While the turn is in flight the status line sits at the foot of the
 * bubble; before anything arrives, a typing indicator stands in its place, and the message actions wait until there is
 * something to act on. A turn whose fns were refused because their system waits for review gets a banner per such system
 * (`held`, worked out across the thread by `heldBanners`), linking to its review for someone who can review. With citations on, each cite in the words is a `[n]` chip (`CiteChip`) whose
 * "Show in result" brings the cited run's card into view (opening its group); an answer that cited nothing says so at
 * its foot.
 *
 * At the Dense Detail level (`dense`) the answer is one line (`DenseLine`: a summary of what it did and the latest fn
 * with its status) and then its words, attachments and links; a call that waits on the person still shows its card, and
 * so, in its place, does a call of a fn that declared it is never grouped (`ungrouped`), which no grouped
 * level folds into a group either.
 * Tapping the line opens the grouped view with reasoning under it (`denseOpen`, the caller's, per answer); on a phone
 * (`denseSheet`) it opens the calls and reasoning in a bottom sheet instead, which can be dragged to full screen, and
 * the answer stays as its line and words. The line is
 * there from the answer's first draw while it arrives and stays once drawn, so nothing moves when it starts or ends.
 */
import type { ChatMessage, Display, Link, MessageId, MessagePart, RunId } from '@fnloom/core';
import { computed, h, ref, watch, type VNode } from 'vue';
import { UiAvatar, UiIcon, UiMarkdown, UiSheet, fullTime, relativeTime } from '../../ui/index.ts';
import { groupPieces, mergeReasoning, needsPerson, splitAlone, type GroupedPiece } from '../logic/groups.ts';
import { denseLatest, denseSummary } from '../logic/dense.ts';
import DenseLine from './DenseLine.vue';
import type { HeldSystem } from '../logic/held.ts';
import { runResult, runShows, THINKING, withRetries, type RunView, type StatusLine as Line } from '../logic/runs.ts';
import { showsRows } from '../../components/tables/tables.ts';
import { answerPieces, type AnswerPiece, type AnswerSegment } from '../logic/thread.ts';
import AttachmentCard from './AttachmentCard.vue';
import CiteChip from './CiteChip.vue';
import { citesByIndex, citesNothing, type ChatCite } from '../logic/cites.ts';
import HeldBanner from './HeldBanner.vue';
import LinkCard from './LinkCard.vue';
import MessageActions from './MessageActions.vue';
import ReasoningBlock from './ReasoningBlock.vue';
import RunGroup from './RunGroup.vue';
import RunList from './RunList.vue';
import RunApproval from '../../components/approvals/RunApproval.vue';
import LiveSlot from './LiveSlot.vue';
import TypingDots from './TypingDots.vue';
import type { GroupStep, MessageAction, RenderView } from './types.ts';

type Attachment = Extract<MessagePart, { type: 'attachment' }>;

const props = withDefaults(defineProps<{
  messages: readonly ChatMessage[];
  authorName: string;
  now: number;
  streaming: boolean;
  failed: boolean;
  runsOf: (message: ChatMessage) => readonly RunView[];
  /** A message's segments in the order they streamed, when the thread saw it stream. */
  liveOf?: (message: ChatMessage) => readonly AnswerSegment[] | undefined;
  collapsed: (run: RunView) => boolean;
  viewOf: (run: RunView) => RenderView<'fn'> | undefined;
  /** How a fn's finished runs look: their card, a line of text, or nothing. */
  displayOf?: (run: RunView) => Display;
  /** Whether a run's fn declared its runs always show as their own card (`FnDecl.ungrouped`): never grouped, never in the Dense line. */
  ungroupedOf?: (run: RunView) => boolean;
  attachmentView: (part: Attachment) => RenderView<'attachment'> | undefined;
  actions: readonly MessageAction[];
  /** The live turn's line, given only to the answer of the turn in flight: its place (`LiveSlot`) is kept until the turn ends. */
  statusLine?: Line | undefined;
  /** Nothing has arrived yet: show the typing indicator. */
  waiting?: boolean;
  flash?: boolean;
  navigate?: ((href: string) => void) | undefined;
  /** Collapse fn calls in a row into one section (the chat's "Group fn calls" option). */
  grouped?: boolean;
  /** The person can review a system's pending changes (an admin): a held-system banner links to its review. */
  canReview?: boolean;
  /**
   * The held-for-review systems this turn shows a banner for (`heldBanners`: refused here, the latest such turn, still
   * waiting, not dismissed).
   */
  held?: readonly HeldSystem[];
  /** A message's cites: its own once settled, else those streamed so far. */
  citesOf?: (message: ChatMessage) => readonly ChatCite[];
  /** Any run the thread holds, for a cite of an earlier turn's run. */
  runOf?: (run: RunId) => RunView | undefined;
  /** A run the person asked to see (a cite's "Show in result"): a group holding it opens. */
  reveal?: { readonly run: RunId; readonly at: number } | undefined;
  /** Whether a group starts collapsed: the person's last choice for groups, else `fallback`. */
  groupStarts?: (fallback: boolean) => boolean;
  /** Leave the model's reasoning out (a Detail level without reasoning). */
  hideReasoning?: boolean;
  /** The Dense Detail level: one line, then the words (the line opens the grouped view with reasoning). */
  dense?: boolean;
  /** Whether this answer's dense line is open (the caller remembers it per answer). */
  denseOpen?: boolean;
  /** On a phone: the dense line opens the answer's calls in a bottom sheet (`UiSheet`), not under the line. */
  denseSheet?: boolean;
  /** The models that wrote it, as a quiet tag in its head (every model with its calls on hover); none when unknown or hidden. */
  modelTag?: { readonly text: string; readonly title: string } | undefined;
}>(), {
  modelTag: undefined,
  groupStarts: (fallback: boolean): boolean => fallback, hideReasoning: false, dense: false, denseOpen: false, denseSheet: false,
  citesOf: (message: ChatMessage): readonly ChatCite[] => message.citations ?? [], runOf: (): undefined => undefined, reveal: undefined,
  grouped: true, canReview: false, held: () => [], displayOf: () => (): Display => 'card', ungroupedOf: (): boolean => false, liveOf: (): undefined => undefined, statusLine: undefined, waiting: false, flash: false, navigate: undefined });

const emit = defineEmits<{
  action: [action: MessageAction];
  runOpen: [run: RunId];
  runToggle: [run: RunId, collapsed: boolean];
  collapseAll: [collapsed: boolean];
  background: [run: RunId];
  tree: [];
  link: [link: Link];
  /** A cite's "Show in result": bring its run's card into view. */
  showRun: [run: RunId];
  /** The person opened or collapsed a group of calls (remembered for groups). */
  groupToggle: [collapsed: boolean];
  /** The person dismissed a system's held-for-review banner. */
  dismissHeld: [system: HeldSystem['system']];
  /** The person opened or closed the dense line. */
  denseToggle: [open: boolean];
}>();

/** Reasoning is left out: never in Dense (its opened view has it). */
const hide = computed(() => !props.dense && props.hideReasoning);
/** Calls are grouped: always in Dense. */
const grouping = computed(() => props.dense || props.grouped);
/** The dense line is closed: the answer shows as its line and its words. */
const denseClosed = computed(() => props.dense && (props.denseSheet || !props.denseOpen));
/** The dense sheet is open (a phone's dense line was tapped); this answer's own, not remembered. */
const sheetOpen = ref(false);
/** The dense line opened or closed: the sheet on a phone, else the caller's open state. */
function denseToggle(open: boolean): void {
  if (props.denseSheet) { sheetOpen.value = open; } else { emit('denseToggle', open); }
}

/**
 * The calls of a piece that take a place in the answer's shape: by their fn's display, not their status, so a call
 * that shows while it runs and hides once done doesn't split reasoning and then merge it again (a reflow).
 */
const placedIn = (ids: readonly RunId[]): number => runsIn(ids).filter((run) => props.displayOf(run) !== 'hidden' || run.status === 'failed').length;
/** Each message's pieces, reasoning next to reasoning (nothing shown between) merged into one block; none when hidden. */
const pieced = computed(() => new Map(props.messages.map((m) => {
  // a call of a fn that is never grouped is a piece of its own, so the calls around it still group
  const merged = mergeReasoning(splitAlone(answerPieces(m, props.liveOf(m)), (id) => runsIn([id]).some((run) => props.ungroupedOf(run))), (piece) => placedIn(piece.runs));
  return [m.id, hide.value ? merged.filter((piece) => piece.kind !== 'reasoning') : merged];
})));
const piecesOf = (message: ChatMessage): AnswerPiece[] => pieced.value.get(message.id) ?? [];
/** Reasoning still arriving: the last piece of a streaming message. */
const thinking = (message: ChatMessage, piece: { readonly key: string }): boolean => message.status === 'streaming' && piecesOf(message).at(-1)?.key === piece.key;
/** A message's runs by id, for its run pieces. */
// a failed run tried again later in the answer is marked `retried`, so it shows as "failed, retried", not a failure
const runsById = computed(() => new Map(withRetries(props.messages.flatMap((m) => props.runsOf(m))).map((run) => [run.id, run])));
const runsIn = (ids: readonly RunId[]): RunView[] => ids.flatMap((id) => { const run = runsById.value.get(id); return run === undefined ? [] : [run]; });
/** How each run shows now, by its fn's display once it is done. */
const showOf = (run: RunView): Display => runShows(run, props.displayOf(run));
/** The runs of a piece that show at all. */
const shownIn = (ids: readonly RunId[]): RunView[] => runsIn(ids).filter((run) => showOf(run) !== 'hidden');
/**
 * The groups drawn while their message streamed, by message and piece key (piece keys repeat from message to message):
 * they stay groups once it settles (no reflow at the end). Only this answer's messages are kept.
 */
const keptGroups = new Map<string, Set<string>>();
/**
 * Each message's pieces with its stretches of fn calls folded into groups (when grouping is on). While a message
 * streams, its last stretch is a group from its first call with the reasoning after it inside (`groupPieces`, live).
 */
const groupedPieces = computed(() => {
  const ids = new Set(props.messages.map((m) => m.id));
  for (const id of keptGroups.keys()) { if (!ids.has(id)) { keptGroups.delete(id); } }
  return new Map(props.messages.map((m) => {
    const live = m.status === 'streaming';
    const kept = keptGroups.get(m.id) ?? new Set<string>();
    // calls that stand alone: results that are rows the person asked to see, and fns that declared they are never grouped
    const alone = (piece: { readonly runs: readonly RunId[] }): boolean => shownIn(piece.runs).some((run) => props.ungroupedOf(run) || showsRows(runResult(run)));
    const pieces = groupPieces(piecesOf(m), grouping.value, (piece) => placedIn(piece.runs), alone, { live, kept });
    if (live) {
      for (const piece of pieces) { if (piece.kind === 'group') { kept.add(piece.key); } }
      if (kept.size > 0) { keptGroups.set(m.id, kept); }
    }
    return [m.id, pieces];
  }));
});
const groupedOf = (message: ChatMessage): GroupedPiece[] => groupedPieces.value.get(message.id) ?? [];
/** A piece's key within the answer (its message and place), which open states and the caret go by. */
const keyOf = (message: ChatMessage, piece: { readonly key: string }): string => `${message.id}-${piece.key}`;
/** A group's steps with their runs, the calls that don't show left out. */
const stepsOf = (piece: Extract<GroupedPiece, { kind: 'group' }>): GroupStep[] => piece.steps.flatMap((step): GroupStep[] => {
  if (step.kind === 'reasoning') { return [step]; }
  const runs = shownIn(step.runs);
  return runs.length === 0 ? [] : [{ kind: 'runs', key: step.key, runs }];
});
/** The last text piece of the last message, where the streaming caret sits. */
const caretKey = computed(() => {
  const last = props.messages.at(-1);
  return last?.status === 'streaming' ? `${last.id}-${piecesOf(last).findLast((p) => p.kind === 'text')?.key ?? ''}` : '';
});
const first = computed(() => props.messages[0]);
/** Nothing of the answer has arrived yet: no text, runs, attachments, links or reasoning. */
const empty = computed(() => props.messages.every((m) => piecesOf(m).length === 0));
/** The answer is on its way but has nothing to show: the typing indicator stands in, and there is nothing to act on. */
const pending = computed(() => empty.value && (props.streaming || props.waiting));
/** The run cards not folded into a group, which Collapse all and Expand all act on. */
const allRuns = computed(() => props.messages.flatMap((m) => groupedOf(m).flatMap((piece) => (piece.kind === 'runs' ? shownIn(piece.runs).filter((run) => showOf(run) === 'card') : []))));
const anyExpanded = computed(() => allRuns.value.some((run) => !props.collapsed(run)));
/** The reasoning pieces opened, by message and piece. */
const openReasoning = ref<ReadonlySet<string>>(new Set());

/**
 * Each group's open state, by message and piece: set when it is first drawn (open while its message streams, else
 * closed, unless the person's last choice for groups says otherwise) and changed only by the person, never by its
 * calls' progress, so it doesn't open and close under the reader.
 */
const groupOpen = ref<ReadonlyMap<string, boolean>>(new Map());
/** First-drawn states not yet in `groupOpen` (kept out of the reactive map, as they are set while drawing). */
const groupFirst = new Map<string, boolean>();

function isGroupOpen(message: ChatMessage, piece: { readonly key: string }): boolean {
  const id = keyOf(message, piece);
  const set = groupOpen.value.get(id) ?? groupFirst.get(id);
  if (set !== undefined) { return set; }
  const open = !props.groupStarts(message.status !== 'streaming');
  groupFirst.set(id, open);
  return open;
}

function setGroup(id: string, open: boolean, byPerson = false): void {
  groupOpen.value = new Map([...groupOpen.value, [id, open]]);
  if (byPerson) { emit('groupToggle', !open); }
}

/** Keep a place for the reasoning row at the foot of an answer still arriving, so reasoning that starts moves nothing. */
const reasoningSlot = computed(() => {
  if (!props.streaming || hide.value || denseClosed.value) { return false; }
  const last = props.messages.at(-1);
  if (last === undefined || last.status !== 'streaming') { return false; }
  const tail = groupedOf(last).at(-1);
  return tail !== undefined && tail.kind !== 'reasoning' && !(tail.kind === 'group' && tail.steps.at(-1)?.kind === 'reasoning');
});

/** The answer's runs that show, in the order they were called: what the dense line sums up (not those always on a card of their own). */
const answerRuns = computed(() => props.messages.flatMap((m) => piecesOf(m).flatMap((piece) => (piece.kind === 'runs' ? shownIn(piece.runs).filter((run) => !props.ungroupedOf(run)) : []))));
/** The answer reasoned (its reasoning is never left out of what Dense counts). */
const reasoned = computed(() => props.messages.some((m) => m.parts.some((part) => part.type === 'reasoning')) || props.messages.some((m) => (props.liveOf(m) ?? []).some((seg) => seg.kind === 'reasoning')));
/** Drawn while the answer arrived: the dense line stays once the answer is done, even with nothing to sum up. */
let denseKept = false;
const denseShows = computed(() => {
  if (!props.dense) { return false; }
  if (props.streaming || answerRuns.value.length > 0 || reasoned.value) { denseKept = true; }
  return denseKept;
});
/** What the live turn waits on now, from its status line, when it says more than that the agent is thinking (the dense line says it). */
const liveNote = computed(() => {
  const lead = props.statusLine?.lead;
  return lead === undefined || lead === '' || lead === THINKING ? undefined : lead;
});
const dense = computed(() => ({
  summary: denseSummary(answerRuns.value, { reasoned: reasoned.value, streaming: props.streaming, note: liveNote.value }),
  latest: denseLatest(answerRuns.value),
  status: answerRuns.value.length === 0 ? undefined : (answerRuns.value.find(needsPerson) ?? answerRuns.value.find((run) => run.status === 'running') ?? answerRuns.value.at(-1))?.status,
}));
/** In a closed dense answer, the calls that wait on the person: their cards still show, so they can be answered. */
const waitingRuns = computed(() => (denseClosed.value ? answerRuns.value.filter(needsPerson) : []));
/**
 * What the dense sheet lists of a message: its reasoning and its calls in order, as cards (the calls on cards of their
 * own in the answer, never grouped or waiting on the person, are left out: they show there already).
 */
type SheetPiece = { key: string; reasoning: string } | { key: string; runs: RunView[] };
const sheetPiecesOf = (message: ChatMessage): SheetPiece[] => piecesOf(message).flatMap((piece): SheetPiece[] => {
  if (piece.kind === 'reasoning') { return [{ key: piece.key, reasoning: piece.text }]; }
  if (piece.kind !== 'runs') { return []; }
  const runs = shownIn(piece.runs).filter((run) => !props.ungroupedOf(run) && !needsPerson(run));
  return runs.length === 0 ? [] : [{ key: piece.key, runs }];
});
/** The answer's calls waiting for approval while its sheet is open: their cards show in the sheet, over the tray it hides. */
const sheetApprovals = computed(() => (sheetOpen.value
  ? props.messages.flatMap((m) => piecesOf(m).flatMap((piece) => (piece.kind === 'runs' ? shownIn(piece.runs) : []))).filter((run) => run.status === 'awaiting-approval')
  : []));
const sheetEmpty = computed(() => props.messages.every((m) => sheetPiecesOf(m).length === 0));
/**
 * What a closed dense answer shows of a message: its words, attachments, links and the calls of fns that are never
 * grouped (`ungrouped`), in order.
 */
const contentOf = (message: ChatMessage): GroupedPiece[] => groupedOf(message).filter((piece) => piece.kind === 'text' || piece.kind === 'attachment' || piece.kind === 'link'
  || (piece.kind === 'runs' && shownIn(piece.runs).some((run) => props.ungroupedOf(run))));
/** The runs a piece draws: in a closed dense answer only its own-card ones (the line sums up the rest). */
const drawnRuns = (ids: readonly RunId[]): RunView[] => (denseClosed.value ? shownIn(ids).filter((run) => props.ungroupedOf(run)) : shownIn(ids));
/** The pieces drawn for a message: all of them, or only its content while the dense line is closed. */
const drawnOf = (message: ChatMessage): GroupedPiece[] => (denseClosed.value ? contentOf(message) : groupedOf(message));

/** Each message's cite chips by marker index, drawn in its words. */
const cites = computed(() => new Map(props.messages.map((m) => [m.id, citesByIndex(props.citesOf(m))])));
/** The answer cited nothing although citations were on: said at its foot. */
const uncited = computed(() => !props.streaming && citesNothing(props.messages));
/** Each message's cite drawer, made once: the same function each draw, so the markdown's settled blocks aren't redrawn. */
const citeDrawers = new Map<MessageId, (index: number) => VNode | undefined>();
/** How a message's words draw a cite marker: its chip, or nothing for a marker with no cite yet. */
function citeOf(message: ChatMessage): (index: number) => VNode | undefined {
  const known = citeDrawers.get(message.id);
  if (known !== undefined) { return known; }
  const drawer = (index: number): VNode | undefined => {
    const cite = cites.value.get(message.id)?.get(index);
    if (cite === undefined) { return undefined; }
    const run = 'run' in cite && cite.run !== undefined ? cite.run : undefined;
    return h(CiteChip, { cite, run: run === undefined ? undefined : runsById.value.get(run) ?? props.runOf(run), onShow: (id: RunId) => { emit('showRun', id); } });
  };
  citeDrawers.set(message.id, drawer);
  return drawer;
}

// a cite's "Show in result" for a run folded into a group here: the group opens, so its card can come into view
watch(() => props.reveal, (reveal) => {
  if (reveal === undefined) { return; }
  for (const message of props.messages) {
    for (const piece of groupedOf(message)) {
      if (piece.kind === 'group' && piece.steps.some((step) => step.kind === 'runs' && step.runs.includes(reveal.run))) { setGroup(keyOf(message, piece), true); }
    }
  }
});

function setReasoning(id: string, open: boolean): void {
  const next = new Set(openReasoning.value);
  if (open) { next.add(id); } else { next.delete(id); }
  openReasoning.value = next;
}

</script>

<template>
  <div v-if="first" :id="`m-${first.id}`" class="answer" :class="{ flash, failed }" data-testid="assistant-answer" :data-turn="first.turn" tabindex="-1">
    <UiAvatar class="avatar" :name="authorName" kind="agent" :size="28" />
    <div class="column">
      <header class="head">
        <span class="author">{{ authorName }}</span>
        <!-- a message with no time (createdAt 0: a system page's conversation, components.Conversation) leaves it out -->
        <time v-if="first.createdAt > 0" class="time" :datetime="new Date(first.createdAt).toISOString()" :title="fullTime(first.createdAt)">{{ relativeTime(first.createdAt, now) }}</time>
        <button
          v-if="allRuns.length > 1" type="button" class="collapse-all" :aria-label="anyExpanded ? 'Collapse all' : 'Expand all'"
          :title="anyExpanded ? 'Collapse all' : 'Expand all'" @click="emit('collapseAll', anyExpanded)"
        >
          <UiIcon :name="anyExpanded ? 'chevrons-down-up' : 'chevrons-up-down'" :size="16" />
        </button>
      </header>
      <div class="body">
        <DenseLine
          v-if="denseShows" :open="denseSheet ? sheetOpen : denseOpen" :summary="dense.summary" :latest="dense.latest" :status="dense.status" :streaming="streaming"
          @update:open="denseToggle"
        />
        <RunList
          v-if="waitingRuns.length > 0" :runs="waitingRuns" :now="now" :collapsed="collapsed" :view-of="viewOf" :show-of="showOf"
          @open="emit('runOpen', $event)" @toggle="(id, c) => emit('runToggle', id, c)" @background="emit('background', $event)"
        />
        <template v-for="message in messages" :key="message.id">
          <template v-for="piece in drawnOf(message)" :key="`${message.id}-${piece.key}`">
            <ReasoningBlock
              v-if="piece.kind === 'reasoning'" :text="piece.text" :thinking="thinking(message, piece)"
              :open="openReasoning.has(keyOf(message, piece))" @update:open="setReasoning(keyOf(message, piece), $event)"
            />
            <div v-else-if="piece.kind === 'text'" class="text" :class="{ caret: caretKey === keyOf(message, piece) }" data-testid="answer-text">
              <UiMarkdown :source="piece.text" :navigate="navigate" :cite="citeOf(message)" />
            </div>
            <RunGroup
              v-else-if="piece.kind === 'group'" :open="isGroupOpen(message, piece)" :steps="stepsOf(piece)" :now="now" :collapsed="collapsed"
              :view-of="viewOf" :show-of="showOf" :thinking-key="message.status === 'streaming' ? piecesOf(message).at(-1)?.key : undefined" @update:open="setGroup(keyOf(message, piece), $event, true)"
              @open="emit('runOpen', $event)" @toggle="(id, c) => emit('runToggle', id, c)" @background="emit('background', $event)"
            />
            <RunList
              v-else-if="piece.kind === 'runs' && drawnRuns(piece.runs).length > 0" :runs="drawnRuns(piece.runs)" :now="now" :collapsed="collapsed" :view-of="viewOf" :show-of="showOf"
              @open="emit('runOpen', $event)" @toggle="(id, c) => emit('runToggle', id, c)" @background="emit('background', $event)"
            />
            <AttachmentCard v-else-if="piece.kind === 'attachment'" :run="piece.part.run" :view-key="`${message.id}-${piece.key}`" :title="piece.part.title" :attachment="piece.part.attachment" :data="piece.part.data" :view="attachmentView(piece.part)" />
            <LinkCard v-else-if="piece.kind === 'link'" :link="piece.link" @open="emit('link', $event)" />
          </template>
        </template>
        <ReasoningBlock v-if="reasoningSlot" class="reasoning-slot" :text="''" :thinking="false" :open="false" aria-hidden="true" inert data-testid="reasoning-slot" />
        <HeldBanner v-for="system in held" :key="system.system" :held="system" :can-review="canReview" @dismiss="emit('dismissHeld', system.system)" />
        <!-- the live turn's place for what is happening now: kept, at one height, until the turn ends (a closed dense line shows it instead) -->
        <LiveSlot v-if="statusLine && !denseClosed" :line="statusLine" :label="`${authorName} is working`" @tree="emit('tree')" />
        <TypingDots v-else-if="pending && !denseShows" :label="`${authorName} is working`" data-testid="answer-typing" />
        <p v-if="uncited" class="uncited" data-testid="answer-uncited"><UiIcon name="info" :size="14" /><span>No citations: this answer doesn’t point to any tool result.</span></p>
      </div>
      <div v-if="!pending" class="meta">
        <MessageActions class="actions" :actions="actions" @action="emit('action', $event)" />
      </div>
    </div>
    <UiSheet
      v-if="denseSheet && denseShows" v-model:open="sheetOpen" :title="dense.summary === '' ? 'What it did' : dense.summary" :description="dense.latest?.text ?? ''"
      data-testid="dense-sheet"
    >
      <div class="sheet-work">
        <template v-for="message in messages" :key="message.id">
          <template v-for="piece in sheetPiecesOf(message)" :key="`${message.id}-${piece.key}`">
            <ReasoningBlock
              v-if="'reasoning' in piece" :text="piece.reasoning" :thinking="thinking(message, piece)"
              :open="openReasoning.has(keyOf(message, piece))" @update:open="setReasoning(keyOf(message, piece), $event)"
            />
            <RunList
              v-else :runs="piece.runs" :now="now" :collapsed="collapsed" :view-of="viewOf" :show-of="showOf"
              @open="emit('runOpen', $event)" @toggle="(id, c) => emit('runToggle', id, c)" @background="emit('background', $event)"
            />
          </template>
        </template>
        <p v-if="sheetEmpty" class="sheet-empty">{{ streaming ? 'Nothing has run yet.' : 'It ran nothing here.' }}</p>
        <!-- the sheet covers the composer's tray: a call waiting for approval is answered here, on the same card -->
        <RunApproval v-for="run in sheetApprovals" :key="`approval-${run.id}`" :run="run.id" :status="run.status" :args="run.args" :pinned="false" />
      </div>
    </UiSheet>
  </div>
</template>

<style scoped>
.answer { display: flex; gap: var(--space-3); min-width: 0; padding: var(--space-1) 0; border-radius: var(--radius-lg); animation: ui-rise-in var(--medium) var(--ease); }
.answer:focus { outline: none; }
.avatar { flex: none; margin-top: 2px; }
.column { display: grid; gap: var(--space-1); flex: 1; min-width: 0; }
.head { display: flex; align-items: baseline; gap: var(--space-2); min-height: 28px; }
.author { font-weight: var(--weight-medium); font-size: var(--text-sm); }
.time { color: var(--text-faint); font-size: var(--text-xs); }
/* which models wrote it: quiet, one line, cut short only past the row's width (the whole list is on hover) */
.model { display: inline-flex; align-items: center; gap: 4px; min-width: 0; color: var(--text-faint); font-size: var(--text-xs); }
.model :deep(svg) { flex: none; }
.model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.collapse-all { margin-left: auto; display: grid; place-items: center; width: 28px; min-height: 28px; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-faint); font-size: var(--text-xs); }
.collapse-all:hover { color: var(--text); }
.body { display: grid; gap: var(--space-3); min-width: 0; line-height: var(--leading); overflow-wrap: anywhere; }
.failed .body { color: var(--text-dim); }
.text { min-width: 0; }
/* a folded reasoning row's place, kept free (and unseen) while the answer arrives */
.reasoning-slot { visibility: hidden; }
.text :deep(table), .text :deep(pre) { max-width: 100%; overflow-x: auto; }
/* one caret, after the last block of the words (never also after the block's own last child) */
.caret :deep(.ui-markdown > :last-child)::after {
  content: ''; display: inline-block; width: 0.5em; height: 1.05em; margin-left: 2px; vertical-align: text-bottom;
  border-radius: 2px; background: var(--accent); animation: caret 1s steps(2) infinite;
}
@keyframes caret { 50% { opacity: 0; } }
.meta { display: flex; min-height: 32px; }
.sheet-work { display: grid; gap: var(--space-2); min-width: 0; }
.sheet-empty { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.uncited {
  display: inline-flex; align-items: center; gap: var(--space-2); justify-self: start; margin: 0; padding: 2px var(--space-2); border: 1px dashed var(--border-strong);
  border-radius: var(--radius-full); color: var(--text-dim); font-size: var(--text-xs);
}
.uncited :deep(svg) { flex: none; color: var(--warn); }
.actions { opacity: 0; transition: opacity var(--fast) var(--ease); }
.answer:hover .actions, .answer:focus-within .actions { opacity: 1; }
@media (hover: none) { .actions { opacity: 1; } }
.flash { animation: ui-flash 1.6s var(--ease); }
</style>
