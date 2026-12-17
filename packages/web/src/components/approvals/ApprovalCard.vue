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
 *
 * Given its `record` (the approval as the hub serves it), the card goes further. When the fn's system draws its own
 * approvals (`client({ approvals })`), that component fills the card between the app's head (the fn, who asks, the wait)
 * and a foot that offers the standard card instead; it answers through the same path. When the hub offers editing
 * (`Approval.edit`), Edit opens the call's args in the app's args form (as running a fn by hand does) and "Approve with
 * changes" sends them: the hub checks the changed call again, refuses it with words shown here, or asks again on a
 * fresh card, which then says what changed and why it is asked again (`EditedArgs`).
 *
 * The hub draws some of its own fns' cards the same way (`HUB_APPROVAL_VIEWS`): a plan's research
 * (`PlanResearchApproval`) shows its fields to change before it starts.
 */
import type { Approval, ApprovalPreview as Preview, Json, ProposalAsk, QualifiedName, Remember } from '@fnloom/core';
import type { ApprovalOutcome } from '@fnloom/sdk';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import ApprovalArgs from './ApprovalArgs.vue';
import RendererHost from '../../chat/components/RendererHost.vue';
import { fnLabel } from '../../chat/logic/labels.ts';
import GinForm from '../../gin/GinForm.vue';
import { problemText } from '../../state/problems.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiButton, UiIcon } from '../../ui/index.ts';
import EditedArgs from './EditedArgs.vue';
import ApprovalAnswer from './ApprovalAnswer.vue';
import ApprovalAsk from './ApprovalAsk.vue';
import ApprovalPreview from './ApprovalPreview.vue';
import ApprovalWait from './ApprovalWait.vue';
import ChatTargets from './ChatTargets.vue';
import PlanResearchApproval from './PlanResearchApproval.vue';

/** The hub's own fns whose approval cards the app draws itself, as a system's approval component would. */
const HUB_APPROVAL_VIEWS: ReadonlySet<string> = new Set(['hub/ctx_plan_research']);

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
  /** The approval as the hub serves it: with it the card offers Edit (`edit`) and the fn's system's own approval view. */
  record?: Approval | undefined;
}>(), { preview: undefined, rememberable: true, ident: '', bounded: false, notice: '', ask: undefined, asker: '', raisedAt: undefined, timeLeft: undefined, record: undefined });
/** `answer` is the filled form when the card asks for one (undefined otherwise, and on Deny). */
/** `answered`: an answer sent from the card itself (Edit, the system's view) was taken, with the hub's approval. */
const emit = defineEmits<{ decide: [approve: boolean, remember: Remember, reason: string, answer: Json | undefined]; answered: [approval: Approval] }>();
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

watch(() => props.ident, () => { remember.value = 'once'; editing.value = false; standard.value = false; problem.value = ''; });

const stores = useStoresIfAny();
/** What the hub offers to edit on this card (the fn's args type, its locked args); undefined when it can't be edited. */
const edit = computed(() => (props.ask === undefined ? props.record?.edit : undefined));
/** The args form is open. */
const editing = ref(false);
/** The person asked for the app's own card over the system's. */
const standard = ref(false);
const busy = ref(false);
/** Why the hub refused the last answer sent from here (edited args that don't fit, a change a policy refuses). */
const problem = ref('');
/** The edit that brought this card back for a fresh look, and why. */
const askedAgain = computed(() => (props.record?.edited?.asked === undefined ? undefined : props.record.edited));

/** Send an answer from this card (Edit, or the system's component) and say how it came out; a refusal shows here and rejects. */
async function sendAnswer(input: { readonly approve: boolean; readonly args?: Json; readonly remember?: Remember; readonly reason?: string }): Promise<ApprovalOutcome> {
  const record = props.record;
  const desk = stores?.chat.approvals;
  if (record === undefined || desk === undefined) { throw new Error("This card can't be answered here."); }
  busy.value = true;
  problem.value = '';
  try {
    const answered = await desk.answer(record, { ...input, remember: canRemember.value && input.args === undefined ? input.remember ?? 'once' : 'once' });
    emit('answered', answered);
    if (answered.status === 'pending') {
      editing.value = false;
      const why = answered.edited?.asked ?? 'It is asked about again.';
      stores?.toasts.ok('Asked again', why);
      return { status: 'asked-again', why };
    }
    stores?.toasts.ok(answered.status === 'approved' ? (input.args === undefined ? 'Approved' : 'Approved with your changes') : 'Denied');
    return { status: answered.status === 'approved' ? 'approved' : 'denied' };
  } catch (error) {
    problem.value = problemText(error, error instanceof Error && error.message !== '' ? error.message : "Couldn't send your answer.");
    throw new Error(problem.value, { cause: error });
  } finally {
    busy.value = false;
  }
}

/** The args form's value, sent as the approval with changes. */
function approveEdited(args: Json): void {
  void sendAnswer({ approve: true, args }).catch(() => undefined);
}

/** The fn's system's own approval view, when a loaded build has one and the person hasn't asked for the standard card. */
const custom = computed(() => {
  const record = props.record;
  if (record === undefined || standard.value) { return undefined; }
  return stores?.chat.renderers.approvalView({
    approval: record.id, run: record.run, fn: record.fn, args: props.args ?? record.args ?? null, preview: props.preview, argsType: edit.value?.args,
    editable: edit.value !== undefined, locked: edit.value?.locked ?? [], rememberable: canRemember.value, irreversible: irreversible.value,
    asker: props.asker === '' ? undefined : props.asker, answer: sendAnswer,
  });
});
/** The hub's own card for one of its fns (a plan's research), unless the person asked for the standard card. */
const hubView = computed(() => props.record !== undefined && !standard.value && props.ask === undefined && HUB_APPROVAL_VIEWS.has(props.record.fn));
/** The fn's args type, for the args' Form and their field labels: the one the hub offers to edit, else the one the chat knows. */
const argsType = computed(() => edit.value?.args ?? stores?.chat.capabilities.invocation(props.fn)?.args);
// outside a chat (the inbox, a run's page, a system page) the systems' builds may not be loaded yet: their approval views need them
onMounted(() => { if (props.record !== undefined) { void stores?.chat.prepareRenderers(); } });
/** Whether the fn's system (or the hub) draws this card (so its view is offered back once the standard card shows). */
const drawn = computed(() => props.record !== undefined && (stores?.chat.renderers.drawsApproval(props.record.fn) === true || HUB_APPROVAL_VIEWS.has(props.record.fn)));
const system = computed(() => props.fn.split('/')[0] ?? '');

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
      <div v-if="askedAgain" class="asked-again" data-testid="approval-asked-again">
        <p class="asked-why"><UiIcon name="warning" :size="13" /><span>{{ askedAgain.asked }} Look again before approving.</span></p>
        <EditedArgs :edited="askedAgain" :after="args" compact />
      </div>
      <PlanResearchApproval
        v-if="hubView && record" :approval="record.id" :args="args ?? record.args ?? null" :preview="preview" :editable="edit !== undefined" :answer="sendAnswer"
      />
      <RendererHost v-else-if="custom" :view="custom" :label="fnLabel(fn)" data-testid="approval-custom" />
      <div v-else-if="editing && edit" class="editing" data-testid="approval-edit-form">
        <p class="edit-note">Change what it runs with. The hub checks the changed call again before it goes ahead<template v-if="edit.locked?.length">; {{ edit.locked.join(', ') }} can't be changed</template>.</p>
        <GinForm :type="edit.args" :initial="args" label="Arguments" submit-label="Approve with changes" :busy="busy" @submit="approveEdited" @cancel="editing = false; problem = ''" />
      </div>
      <div v-else class="body" data-testid="approval-body">
        <ApprovalArgs v-if="showArgs" :args="args" :type="argsType" data-testid="approval-args" />
        <ChatTargets v-if="chatPick" :chats="chatPick" pickable :ident="ident" @change="answer = $event" />
        <ApprovalPreview v-if="preview" :preview="preview" :omit-chats="chatPick !== undefined" />
      </div>
      <ApprovalAsk v-if="ask && !chatPick && !custom && !hubView" :type="ask.type" :label="ask.label" :ident="ident" @change="answer = $event" />
      <p v-if="problem !== ''" class="problem" role="alert" data-testid="approval-problem">{{ problem }}</p>
      <slot name="after" />
    </div>
    <footer v-if="custom || hubView" class="foot custom-foot">
      <span class="drawn-by">Shown by {{ system }}</span>
      <div class="custom-buttons">
        <slot name="buttons" remember="once" />
        <UiButton size="sm" variant="ghost" data-testid="approval-standard" @click="standard = true">Standard card</UiButton>
      </div>
    </footer>
    <footer v-else-if="!editing" class="foot">
      <ApprovalAnswer v-model:remember="remember" :rememberable="canRemember" :irreversible="irreversible" :ident="ident" :blocked="blocked" :approve-label="approveLabel" :deny-label="denyLabel" @decide="decide">
        <template #buttons="scope">
          <slot name="buttons" :remember="scope.remember" />
          <UiButton v-if="drawn && standard" size="sm" variant="ghost" data-testid="approval-system-view" @click="standard = false">{{ system }}'s view</UiButton>
          <UiButton v-if="edit" size="sm" variant="ghost" icon="edit" data-testid="approval-edit" @click="editing = true">Edit</UiButton>
        </template>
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
.editing { display: grid; gap: var(--space-2); min-width: 0; }
.edit-note { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); font-size: var(--text-sm); overflow-wrap: anywhere; }
.asked-again { display: grid; gap: var(--space-2); min-width: 0; }
.asked-why { display: flex; align-items: flex-start; gap: var(--space-1); margin: 0; color: var(--warn); font-size: var(--text-sm); }
.custom-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.drawn-by { color: var(--text-faint); font-size: var(--text-xs); }
.custom-buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-left: auto; }
</style>
