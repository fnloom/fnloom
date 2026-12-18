<script setup lang="ts">
/**
 * A person's message: on the right in the accent bubble when it is your own, on the left with the author's name and
 * avatar when it is someone else's. A reply shows a small quote that jumps to the original. A long message (a
 * pasted log) collapses after a few lines behind Show more. What the hub and hooks added for the model sits under it
 * behind a small icon in the meta row, beside the icons for what the index suggested (with counts, only when any). Runs the person started with `!` show
 * as live run cards under it. The action bar sits in the margin. A message the chat hides (only a form's answers or
 * what the hub added) shows only in debug mode, as a dashed bubble listing what the model read.
 */
import { notifiedLabel, type ChatMessage, type Link, type MessagePart, type QualifiedName, type RunId } from '@fnloom/core';
import { computed, onMounted, ref } from 'vue';
import { UiAvatar, UiIcon, fullTime, relativeTime } from '../../ui/index.ts';
import type { MessageSuggestions, SuggestionItem } from '../logic/session.ts';
import type { RunView } from '../logic/runs.ts';
import { inputAnswerText, splitParts, systemsChangedLines, type MentionPart } from '../logic/thread.ts';
import AttachmentCard from './AttachmentCard.vue';
import LinkCard from './LinkCard.vue';
import MessageActions from './MessageActions.vue';
import PartList from './PartList.vue';
import { useFnNotice } from '../../fns/state/fn-notices.ts';
import RunCard from './RunCard.vue';
import SuggestionChips from './SuggestionChips.vue';
import type { MessageAction, RenderView } from './types.ts';

const props = withDefaults(defineProps<{
  message: ChatMessage;
  mine: boolean;
  authorName: string;
  now: number;
  commandName: (context: QualifiedName) => string;
  suggestions: MessageSuggestions;
  actions: readonly MessageAction[];
  /** The message this replies to. */
  quote?: { readonly author: string; readonly excerpt: string } | undefined;
  flash?: boolean;
  /** How many lines show before Show more. */
  clampLines?: number;
  /** The runs this message started (`!` invocations), as far as known. */
  runs?: readonly RunView[];
  /** A run's renderer and its props, when its system has one. */
  viewOf?: (run: RunView) => RenderView<'fn'> | undefined;
  /** Whether a run's card is collapsed. */
  collapsed?: (run: RunView) => boolean;
  /** The messages carrying what its runs attached (diffs, files, links), shown under its run cards. */
  carried?: readonly ChatMessage[];
  /** An attachment's renderer and its props, when its system has one. */
  attachmentView?: (part: Attachment) => RenderView<'attachment'> | undefined;
  /** Only hidden parts (shown in debug mode alone): drawn as a dashed bubble of what the model read. */
  hidden?: boolean;
}>(), {
  quote: undefined, flash: false, clampLines: 8, runs: () => [], viewOf: () => undefined, collapsed: () => false, carried: () => [], attachmentView: () => undefined,
  hidden: false,
});

const emit = defineEmits<{
  action: [action: MessageAction];
  quote: [];
  mentionHover: [part: MentionPart, anchor: HTMLElement];
  mentionLeave: [];
  mentionOpen: [part: MentionPart, anchor: HTMLElement];
  suggestion: [item: SuggestionItem, kind: 'context' | 'fn'];
  run: [run: RunId];
  runToggle: [run: RunId, collapsed: boolean];
  background: [run: RunId];
  link: [link: Link];
}>();
const noticeOf = useFnNotice();

type Attachment = Extract<MessagePart, { type: 'attachment' }>;
/** What its runs attached, in order. */
const outputs = computed(() => props.carried.flatMap((m) => m.parts.flatMap((part, i) => (part.type === 'attachment' || part.type === 'link' ? [{ key: `${m.id}-${i}`, part }] : []))));

const split = computed(() => splitParts(props.message.parts));
/** A message that is only `!` invocations whose run cards show under it: the cards say it all, so no bubble. */
const onlyRuns = computed(() => split.value.shown.length > 0
  && split.value.shown.every((part) => part.type === 'invocation' && props.runs.some((run) => run.id === part.run)));
/** What else went to the model with the message; the suggestions are left out, as their chips beside the time list them. */
const addedText = computed(() => split.value.added.flatMap((part: MessagePart): string[] => {
  if (part.type === 'told') { return [part.text]; }
  if (part.type === 'input-answer') { return [inputAnswerText(part)]; }
  if (part.type === 'systems-changed') { return systemsChangedLines(part).map((line) => `Systems changed: ${line}`); }
  if (part.type === 'loaded-for-you') { return [`Loaded for you: ${[...part.context.map((c) => c.context), ...part.fns.map((f) => f.fn)].join(', ')}`]; }
  if (part.type !== 'extra' && part.type !== 'hook') { return []; }
  return part.blocks.flatMap((block): string[] => {
    switch (block.type) {
      case 'text': return [`<${block.tag}> ${block.text}`];
      case 'load': return [`Loaded: ${[...(block.context ?? []), ...(block.fns ?? [])].join(', ')}`];
      case 'suggest-context': case 'suggest-fns': return [];
    }
  });
}));
/**
 * Everything that went to the model with the message that the person didn't write, each with a title: what the hub
 * told it (the chat's instructions, settings changed, citations, a subagent's brief), the time, what was loaded, hooks'
 * blocks, systems that changed, a form's answers. The "+N hidden" chip under the message lists them.
 */
const hiddenItems = computed(() => split.value.added.flatMap((part: MessagePart): Array<{ title: string; text: string }> => {
  switch (part.type) {
    case 'told': return [{ title: part.title, text: part.text }];
    case 'input-answer': return [{ title: `Answers: ${part.title}`, text: inputAnswerText(part) }];
    // never an empty "Systems changed": a part with nothing to show is left out
    case 'systems-changed': { const lines = systemsChangedLines(part); return lines.length === 0 ? [] : [{ title: 'Systems changed', text: lines.join('\n') }]; }
    case 'loaded-for-you': return [{ title: part.by === 'recall' ? 'Memories recalled' : 'Loaded for you', text: [...part.context.map((c) => c.title ?? c.context), ...part.fns.map((f) => f.label)].join(', ') }];
    case 'extra': case 'hook': {
      const lines = part.blocks.flatMap((block): string[] => (block.type === 'text' ? [`<${block.tag}> ${block.text}`] : block.type === 'load' ? [`Loaded: ${[...(block.context ?? []), ...(block.fns ?? [])].join(', ')}`] : []));
      const title = part.type === 'extra' ? (part.extra === 'local-time' ? 'Your local time' : 'Suggestions') : `From ${part.hook}`;
      return lines.length === 0 ? [] : [{ title, text: lines.join('\n') }];
    }
    case 'text': case 'mention': case 'command': case 'file': case 'invocation': case 'call': case 'reasoning': case 'attachment': case 'link': case 'kept-effects': case 'settings-change': return [];
  }
}));
const showAdded = ref(false);
const body = ref<HTMLElement | null>(null);
const long = ref(false);
const expanded = ref(false);
const touchMore = ref(false);

onMounted(() => {
  const el = body.value;
  if (el === null) { return; }
  const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 22;
  long.value = el.scrollHeight > line * (props.clampLines + 1);
});
</script>

<template>
  <div
    :id="`m-${message.id}`" class="user-message" :class="{ mine, flash, 'touch-more': touchMore }" data-testid="user-message" :data-message="message.id"
    tabindex="-1"
  >
    <UiAvatar v-if="!mine" class="avatar" :name="authorName" :size="28" />
    <div class="column" :class="{ 'has-runs': runs.length > 0 }">
      <span v-if="!mine" class="author">{{ authorName }}</span>
      <button v-if="quote" type="button" class="quote" data-testid="reply-quote" @click="emit('quote')">
        <UiIcon name="reply" :size="12" />
        <span class="quote-author">{{ quote.author }}</span>
        <span class="quote-text">{{ quote.excerpt }}</span>
      </button>
      <div v-if="hidden" class="bubble hidden-bubble" data-testid="hidden-message">
        <span class="hidden-label"><UiIcon name="eye" :size="12" /> Hidden from the chat · the model read</span>
        <pre v-for="(line, i) in addedText" :key="i" class="hidden-line">{{ line }}</pre>
      </div>
      <div v-else-if="!onlyRuns" class="bubble" :class="{ clamped: long && !expanded, failed: message.status === 'failed' }" :style="{ '--lines': clampLines }">
        <div ref="body" class="body">
          <PartList
            :parts="split.shown" :command-name="commandName"
            @hover="(part, anchor) => emit('mentionHover', part, anchor)" @leave="emit('mentionLeave')" @open="(part, anchor) => emit('mentionOpen', part, anchor)"
            @run="emit('run', $event)"
          />
        </div>
        <button v-if="long" type="button" class="more" @click="expanded = !expanded">{{ expanded ? 'Show less' : 'Show more' }}</button>
      </div>
      <div v-if="runs.length > 0" class="runs">
        <RunCard
          v-for="run in runs" :key="run.id" :run="run" :now="now" :collapsed="collapsed(run)" :view="viewOf(run)" :notice="noticeOf(run.fn)" :byline="mine ? 'You ran this' : `${authorName} ran this`"
          @open="emit('run', run.id)" @toggle="emit('runToggle', run.id, $event)" @background="emit('background', run.id)"
        />
        <template v-for="output in outputs" :key="output.key">
          <AttachmentCard
            v-if="output.part.type === 'attachment'" :run="output.part.run" :view-key="output.key" :title="output.part.title" :attachment="output.part.attachment" :data="output.part.data" :view="attachmentView(output.part)"
          />
          <LinkCard v-else :link="output.part.link" @open="emit('link', $event)" />
        </template>
      </div>
      <div class="meta">
        <time v-if="message.createdAt > 0" class="time" :datetime="new Date(message.createdAt).toISOString()" :title="fullTime(message.createdAt)">{{ relativeTime(message.createdAt, now) }}</time>
        <!-- sent from a chat notice (`hub/notify_me`): the button pressed, or a reply -->
        <span v-if="message.notified" class="via" data-testid="via-notification" :title="`From the notification “${message.notified.title}”`"><UiIcon name="bell" :size="12" />{{ notifiedLabel(message.notified) }}</span>
        <!-- "Wait for these": held for the chat's background runs, or called off before the AI read it -->
        <span v-if="message.hold?.state === 'waiting'" class="via" data-testid="message-waiting" title="Waiting for the background work to finish before the AI reads it"><UiIcon name="clock" :size="12" />Waiting</span>
        <span v-else-if="message.hold?.state === 'cancelled'" class="via" data-testid="message-waiting-cancelled" title="You called it off: the AI never read it"><UiIcon name="x" :size="12" />Not sent</span>
        <SuggestionChips :suggestions="suggestions" @use="(item, kind) => emit('suggestion', item, kind)" />
        <button
          v-if="hiddenItems.length > 0 && !hidden" type="button" class="added-toggle touch-target" data-testid="added-for-model" title="What else went to the model with this message"
          :aria-label="`${hiddenItems.length} hidden ${hiddenItems.length === 1 ? 'part' : 'parts'} went to the model with this message`" :aria-expanded="showAdded ? 'true' : 'false'" @click="showAdded = !showAdded"
        >
          <UiIcon name="eye" :size="12" /><span>+{{ hiddenItems.length }} hidden</span>
        </button>
        <button type="button" class="more-tap" aria-label="More actions" @click="touchMore = !touchMore"><UiIcon name="more" :size="16" /></button>
        <MessageActions class="actions" :actions="actions" @action="emit('action', $event)" />
      </div>
      <ul v-if="showAdded && hiddenItems.length > 0 && !hidden" class="added-list" data-testid="added-list">
        <li v-for="(item, i) in hiddenItems" :key="i" class="added-item">
          <details>
            <summary class="added-title">{{ item.title }}</summary>
            <pre class="added-text">{{ item.text }}</pre>
          </details>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.user-message { display: flex; gap: var(--space-3); justify-content: flex-start; min-width: 0; padding: var(--space-1) 0; border-radius: var(--radius-lg); animation: ui-rise-in var(--medium) var(--ease); }
.user-message.mine { justify-content: flex-end; }
.user-message:focus { outline: none; }
.avatar { flex: none; margin-top: 18px; }
.column { display: grid; justify-items: start; gap: var(--space-1); min-width: 0; max-width: min(85%, var(--readable)); }
/* a run card needs room to show its renderer, however short the message that started it */
/* with runs it takes the answer column's width (all but the agent's avatar), so cards line up across the thread */
.column.has-runs { width: calc(100% - 28px - var(--space-3)); max-width: none; }
.runs { display: grid; gap: var(--space-2); justify-self: stretch; min-width: 0; }
.mine .column { justify-items: end; }
.author { font-size: var(--text-xs); color: var(--text-faint); padding: 0 var(--space-2); }
.quote {
  display: flex; align-items: center; gap: 6px; max-width: 100%; padding: 2px var(--space-2); border: 0; border-left: 2px solid var(--accent);
  border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text-dim); font-size: var(--text-xs); text-align: left;
}
.quote-author { flex: none; font-weight: var(--weight-medium); }
.quote-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bubble {
  position: relative; display: grid; min-width: 0; max-width: 100%; padding: var(--space-2) var(--space-4); border-radius: var(--radius-lg);
  background: var(--surface-2); color: var(--text); line-height: var(--leading);
}
.mine .bubble { background: var(--accent); color: var(--on-accent); border-bottom-right-radius: var(--radius-sm); }
.user-message:not(.mine) .bubble { border-bottom-left-radius: var(--radius-sm); }
.bubble.hidden-bubble { gap: var(--space-1); border: 1px dashed var(--border-strong); background: transparent; color: var(--text-dim); font-size: var(--text-sm); }
.hidden-label { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--text-faint); font-size: var(--text-xs); }
.hidden-line { margin: 0; font: var(--text-xs) var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.bubble.failed { box-shadow: inset 0 0 0 1px var(--danger); }
.body { min-width: 0; }
.clamped .body { max-height: calc(var(--lines) * 1lh); overflow: hidden; mask-image: linear-gradient(to bottom, #000 60%, transparent); }
.more { justify-self: start; margin-top: var(--space-1); padding: 0; border: 0; background: transparent; color: inherit; font-size: var(--text-sm); font-weight: var(--weight-medium); text-decoration: underline; }
.added-toggle { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius-full); background: transparent; color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; }
.added-toggle:hover, .added-toggle[aria-expanded='true'] { color: var(--text-dim); background: var(--surface-2); }
.added-toggle:focus-visible { outline: none; box-shadow: var(--ring); }
.added-item { display: grid; }
.added-title { cursor: pointer; color: var(--text-dim); font-weight: var(--weight-medium); }
.added-text { margin: var(--space-1) 0 0; max-height: 240px; overflow: auto; font: var(--text-xs) var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.added-list { display: grid; gap: var(--space-1); max-width: 100%; margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: var(--surface-2); color: var(--text-faint); font-size: var(--text-xs); list-style: none; overflow-wrap: anywhere; }
.meta { display: flex; align-items: center; gap: 2px; min-height: 28px; }
.via { display: inline-flex; align-items: center; gap: 4px; padding: 0 var(--space-2); color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; }
.mine .meta { flex-direction: row-reverse; }
.time { padding: 0 var(--space-1); color: var(--text-faint); font-size: var(--text-xs); }
.actions { opacity: 0; transition: opacity var(--fast) var(--ease); }
.user-message:hover .actions, .user-message:focus-within .actions, .touch-more .actions { opacity: 1; }
.more-tap { display: none; place-items: center; width: 32px; height: 32px; border: 0; border-radius: var(--radius); background: transparent; color: var(--text-faint); }
@media (hover: none) {
  .more-tap { display: grid; }
  .actions { display: none; }
  .touch-more .actions { display: inline-flex; opacity: 1; }
}
.flash { animation: ui-flash 1.6s var(--ease); }
</style>
