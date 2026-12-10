<script setup lang="ts">
/**
 * One run waiting for approval, wherever it is answered (above the chat's composer, in the inbox): what it is — the
 * preview's one line (its fn's name under it), or "Allow <fn>?" — the fn in plain words, its qualified name on hover, never a pill that opens the fn's window — and what it will do (the system's preview: SQL, the rows it touches, a type
 * change; without one, its args in readable form), then Approve or Deny. Deny can carry a reason, which goes back to
 * whoever called it. How long to remember the answer is offered only where it may be remembered.
 *
 * The call's args (a bash call's whole command) always show, above a preview that has no code of its own. The card's
 * height is capped (by the chat's tray when `bounded`, else to most of the screen, as in the inbox): its title stays
 * at the top and Approve / Deny in a footer at the bottom, and what is between scrolls on its own, so a twenty-file
 * list never pushes the buttons out of sight (s175653). Toasts never cover it (`data-keep-clear`, `ui/keep-clear.ts`).
 *
 * A proposal that asks for something (`ask`, build 9: a question Claude waits on) shows its form under the body, never
 * cut; Approve waits until the form's value fits, and the value goes with the answer.
 */
import type { ApprovalPreview as Preview, Json, ProposalAsk, QualifiedName, Remember } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import ArgList from '../../chat/components/ArgList.vue';
import { fnLabel } from '../../chat/logic/labels.ts';
import { UiIcon } from '../../ui/index.ts';
import ApprovalAnswer from './ApprovalAnswer.vue';
import ApprovalAsk from './ApprovalAsk.vue';
import ApprovalPreview from './ApprovalPreview.vue';
import ApprovalWait from './ApprovalWait.vue';
import ChatTargets from './ChatTargets.vue';

const props = withDefaults(defineProps<{
  fn: QualifiedName;
  description: string;
  args: Json | undefined;
  preview?: Preview | undefined;
  /** Whether "this chat" and "always" are offered; otherwise every answer is for this run only. */
  rememberable?: boolean;
  /** Changes when another approval takes the card, which clears a half-typed reason. */
  ident?: string;
  /** The card's height is capped by where it sits (the chat's tray); otherwise it is capped to most of the screen. */
  bounded?: boolean;
  /** Its fn's notice ("This usually takes about 3 minutes."), so the person knows before approving. */
  notice?: string;
  /** The form the approver fills (a proposal's `ask`); its value is sent with Approve. */
  ask?: ProposalAsk | undefined;
  /** The subagent whose call asks (what it was asked to do), named on the card. */
  asker?: string;
  /** When the card was raised: a live "Waiting for approval · 4m 12s" counts from it (Phase 1 item 7b). */
  raisedAt?: number | undefined;
  /** The time the waiting chat or subagent has left, paused while it waits. */
  timeLeft?: number | undefined;
}>(), { preview: undefined, rememberable: true, ident: '', bounded: false, notice: '', ask: undefined, asker: '', raisedAt: undefined, timeLeft: undefined });
/** `answer` is the filled form when the card asks for one (undefined otherwise, and on Deny). */
const emit = defineEmits<{ decide: [approve: boolean, remember: Remember, reason: string, answer: Json | undefined] }>();
defineSlots<{ badge?: () => unknown; after?: () => unknown; buttons?: (scope: { remember: Remember }) => unknown }>();

const remember = ref<Remember>('once');
/** The form's value while it fits; undefined while it doesn't (or there is no form). */
const answer = shallowRef<Json | undefined>(undefined);
/** An optional form (an "always allow" tick) may be left as it is; Approve waits for any other form to fit. */
const optional = computed(() => props.ask?.type.name === 'optional');
/**
 * A message to other chats (`hub/chat_send`): its chats with a tick each, in place of the form, whose ticked keys are
 * the answer (the form fills `to`).
 */
const chatPick = computed(() => {
  const part = props.preview?.parts.find((one) => one.type === 'chats');
  return part?.type === 'chats' && props.ask?.into === 'to' ? part.chats : undefined;
});
const blocked = computed(() => props.ask !== undefined && !optional.value && answer.value === undefined);
const approveLabel = computed(() => (props.ask === undefined || optional.value ? 'Approve' : chatPick.value !== undefined ? 'Send' : 'Answer'));
/** A question is skipped, not denied. */
const denyLabel = computed(() => (approveLabel.value === 'Answer' ? 'Skip' : 'Deny'));
const title = computed(() => props.preview?.title ?? `Allow ${fnLabel(props.fn)}?`);
// the preview's title already says what the fn does, so its label isn't repeated under it
const subtitle = computed(() => props.description);
const irreversible = computed(() => props.preview?.irreversible === true);
/** A call that touches sensitive files is asked about every time: its answer is never remembered. */
const canRemember = computed(() => props.rememberable && props.preview?.parts.some((part) => part.type === 'flags') !== true);
/** The args show unless the preview already shows what runs (its code, or the chats and the message); with no preview they are all there is. */
const showArgs = computed(() => props.args !== undefined && props.preview?.parts.some((part) => part.type === 'code' || part.type === 'chats') !== true);

watch(() => props.ident, () => { remember.value = 'once'; });

/**
 * Which ends of the scrolling middle have more beyond them ('' none, 'top', 'bottom', 'both'): those ends fade, so a
 * long list of files shows that it scrolls (review 10).
 */
const scroller = ref<HTMLElement | null>(null);
const more = ref<'' | 'top' | 'bottom' | 'both'>('');
function measure(): void {
  const el = scroller.value;
  if (el === null) { more.value = ''; return; }
  const top = el.scrollTop > 1;
  const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  more.value = top && bottom ? 'both' : top ? 'top' : bottom ? 'bottom' : '';
}
let observer: ResizeObserver | undefined;
onMounted(() => {
  measure();
  if (typeof ResizeObserver !== 'undefined' && scroller.value !== null) {
    observer = new ResizeObserver(measure);
    observer.observe(scroller.value);
    for (const child of scroller.value.children) { observer.observe(child); }
  }
});
onBeforeUnmount(() => { observer?.disconnect(); });

function decide(approve: boolean, remembered: Remember, reason: string): void {
  if (approve && blocked.value) { return; }
  emit('decide', approve, remembered, reason, approve && props.ask !== undefined ? answer.value : undefined);
}
</script>

<template>
  <section class="approval" :class="{ bounded }" role="region" aria-label="Approval needed" data-testid="approval-card" data-keep-clear>
    <header class="head">
      <span class="icon" :class="{ danger: irreversible }"><UiIcon name="shield" :size="16" /></span>
      <div class="titles">
        <h3 v-if="preview?.title" class="title">{{ title }}</h3>
        <h3 v-else class="title">Allow <span class="title-fn" :title="fn" data-testid="approval-fn">{{ fnLabel(fn) }}</span>?</h3>
        <p v-if="preview?.title" class="fn-line" :title="fn" data-testid="approval-fn">{{ fnLabel(fn) }}</p>
        <p v-if="asker !== ''" class="asker" data-testid="approval-asker"><UiIcon name="sparkles" :size="13" /><span>Asked by the subagent “{{ asker }}”</span></p>
        <p v-if="raisedAt !== undefined" class="waited"><ApprovalWait :since="raisedAt" :asker="asker" :left="timeLeft" /></p>
        <p v-if="subtitle !== ''" class="description">{{ subtitle }}</p>
        <p v-if="notice !== ''" class="notice" data-testid="approval-notice"><UiIcon name="clock" :size="13" /><span>{{ notice }}</span></p>
      </div>
      <slot name="badge" />
    </header>
    <div ref="scroller" class="scroll" :data-more="more || undefined" data-testid="approval-scroll" @scroll.passive="measure">
      <div class="body" data-testid="approval-body">
        <ArgList v-if="showArgs" :args="args" :max="4000" data-testid="approval-args" />
        <ChatTargets v-if="chatPick" :chats="chatPick" pickable :ident="ident" @change="answer = $event" />
        <ApprovalPreview v-if="preview" :preview="preview" :omit-chats="chatPick !== undefined" />
      </div>
      <ApprovalAsk v-if="ask && !chatPick" :type="ask.type" :label="ask.label" :ident="ident" @change="answer = $event" />
      <slot name="after" />
    </div>
    <footer class="foot">
      <ApprovalAnswer v-model:remember="remember" :rememberable="canRemember" :irreversible="irreversible" :ident="ident" :blocked="blocked" :approve-label="approveLabel" :deny-label="denyLabel" @decide="decide">
        <template #buttons="scope"><slot name="buttons" :remember="scope.remember" /></template>
      </ApprovalAnswer>
    </footer>
  </section>
</template>

<style scoped>
.approval {
  display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-3) var(--space-4);
  border: 1px solid var(--warn); border-radius: var(--radius-lg); background: var(--surface); box-shadow: 0 0 0 3px var(--warn-soft);
}
/* the head and the footer keep their size; what is between scrolls on its own, so the buttons never leave the card */
.approval { display: flex; flex-direction: column; max-height: min(80dvh, 760px); overflow: hidden; }
.approval > * { flex: none; }
.approval > .scroll { display: grid; align-content: start; gap: var(--space-3); flex: 0 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
/* the ends with more beyond them fade, and the footer casts a shadow while there is more below */
.scroll[data-more='bottom'] { mask-image: linear-gradient(to bottom, #000 calc(100% - 36px), transparent); }
.scroll[data-more='top'] { mask-image: linear-gradient(to top, #000 calc(100% - 36px), transparent); }
.scroll[data-more='both'] { mask-image: linear-gradient(to bottom, transparent, #000 36px, #000 calc(100% - 36px), transparent); }
.scroll[data-more='bottom'] + .foot, .scroll[data-more='both'] + .foot { box-shadow: 0 -8px 12px -10px rgb(0 0 0 / 0.6); }
.body { display: grid; align-content: start; gap: var(--space-2); min-width: 0; }
.foot { padding-top: var(--space-2); border-top: 1px solid var(--border); }
.head { display: flex; align-items: flex-start; gap: var(--space-3); min-width: 0; }
.icon { display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: var(--radius); background: var(--warn-soft); color: var(--warn); }
.icon.danger { background: var(--danger-soft); color: var(--danger); }
.titles { display: grid; gap: 2px; flex: 1; min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.description { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.title-fn { font-weight: inherit; }
.fn-line { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.asker { display: flex; align-items: baseline; gap: var(--space-1); min-width: 0; margin: 0; color: var(--accent, var(--text)); font-size: var(--text-xs); overflow-wrap: anywhere; }
.waited { margin: 0; }
.notice { display: flex; align-items: center; gap: var(--space-1); margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
</style>
