<script setup lang="ts">
/**
 * The composer, pinned under the thread. A textarea that grows with its text up to a third of the thread's height (half
 * the screen at most), then scrolls;
 * 16px text so phones don't zoom. Enter sends on a hardware keyboard (Shift+Enter breaks the line); on touch Enter
 * breaks the line and the button sends; Ctrl/Cmd+Enter always sends. Mention chips show highlighted in the text.
 *
 * The text always has the box's full width, with the attach, dictate and send row under it. Only on a short, wide screen
 * (a phone on its side) does a one-line message sit beside the row, to save height; as soon as it needs a second line
 * the box stacks and stays stacked until it is emptied, so it never flips back and forth while typing (the same
 * textarea moves, so focus and the caret stay put). A phone upright with its keyboard up is short but narrow: stacked.
 *
 * Around it: the picker (`@`, `/`, `!`) floating above, with arrow keys and Enter working only while it is open;
 * the reply or edit strip; the command argument hint; staged files (a picture can be marked up); attach (pick, drop,
 * paste images, or take a photo on a phone, which opens the markup component first); dictation;
 * reply-all; and Send, with the run control beside it (Stop while a turn runs, Resume while it is paused; it can pick
 * which running fns to pause, resume or cancel). Under it, who will answer when that isn't the usual agent. It draws what it is given and reports what the person does.
 *
 * The request cost warning (`costWarning`, when the admin set a threshold and the draft is estimated over it) sits
 * above the box in the same place as the pickers, which cover it while they are open.
 *
 * A chat suggestion (`suggestion`, the one next message offered after the last answer) is the placeholder while the box
 * is empty: Enter (or Send) sends it as it is, Tab puts it in the box to change first.
 */
import type { RunId, SessionControls } from '@fnloom/core';
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { UiAboveInput, UiIcon, UiIconButton } from '../../ui/index.ts';
import { enterSends, type CommandHint } from '../logic/composer.ts';
import { formatDuration } from '../logic/format.ts';
import type { PickerItem } from '../state/composer.ts';
import type { ControlVerb } from '../logic/controls.ts';
import type { CostWarningView } from '../state/request-cost.ts';
import type { StagedFile } from '../state/uploads.ts';
import type { VoiceState } from '../state/voice.ts';
import CostWarning from './CostWarning.vue';
import FileChips from './FileChips.vue';
import PickerList from './PickerList.vue';
import RunControl from './RunControl.vue';

const props = withDefaults(defineProps<{
  text: string;
  /** Where to put the caret next; applied when it changes. */
  caretRequest?: number | undefined;
  placeholder: string;
  /** Chips in the text (`@label`), highlighted. */
  tokens: readonly string[];
  canSend: boolean;
  sending: boolean;
  running: boolean;
  paused: boolean;
  stopping: boolean;
  controls?: SessionControls | undefined;
  /** Stop cancels at once; its panel opens from the menu beside it or a long press (a system page's composer). */
  immediateStop?: boolean;
  picker: { readonly open: boolean; readonly kind: 'mention' | 'command' | 'invoke' | undefined; readonly items: readonly PickerItem[]; readonly active: number; readonly loading: boolean };
  hint?: CommandHint | undefined;
  files: readonly StagedFile[];
  /** The message being replied to. */
  reply?: { readonly author: string; readonly excerpt: string } | undefined;
  /** Editing an earlier message: sending undoes the turns after it. */
  editing?: boolean;
  replyAll: { readonly shown: boolean; readonly on: boolean };
  /** Who will answer, when it isn't the usual agent ("No agent will answer; reply to one"); '' says nothing. */
  answerers: string;
  canAttach: boolean;
  /** `heard`: what dictation has heard so far while recording (live text, finalised into the draft on stop). */
  voice: { readonly available: boolean; readonly state: VoiceState; readonly startedAt: number; readonly problem: string; readonly heard: string };
  now: number;
  touch: boolean;
  /** A short note under the box ("2 runs moved to background"). */
  note?: string;
  /** Staged pictures can be marked up, and a phone can take a photo to mark up and send. */
  canMark?: boolean;
  /** "Screenshot a page" is offered (the web system's `web/screenshot` can run here). */
  canScreenshot?: boolean;
  /** The one chat suggestion offered after the last answer: the placeholder while the box is empty. */
  suggestion?: string | undefined;
  /** The request cost warning for the draft (the admin's threshold), shown above the box while no picker is open. */
  costWarning?: CostWarningView | undefined;
}>(), { suggestion: undefined, costWarning: undefined, caretRequest: undefined, controls: undefined, immediateStop: false, hint: undefined, reply: undefined, editing: false, note: '', canMark: false, canScreenshot: false });

const emit = defineEmits<{
  input: [text: string, caret: number];
  caret: [caret: number];
  send: [];
  /** Pause, resume or cancel: the runs named, or all (`undefined`). */
  control: [verb: ControlVerb, runs: readonly RunId[] | undefined];
  pickerMove: [delta: number];
  pickerHover: [index: number];
  pick: [item: PickerItem | undefined];
  pickerDismiss: [];
  attach: [files: File[]];
  removeFile: [id: number];
  retryFile: [id: number];
  /** Mark up a staged picture. */
  markupFile: [id: number];
  /** A photo taken with the phone's camera, to mark up before it is staged. */
  photo: [file: File];
  /** Take a picture of a web page, mark it up and stage it. */
  screenshot: [];
  clearReply: [];
  cancelEdit: [];
  replyAll: [on: boolean];
  voiceStart: [];
  voiceStop: [];
  voiceCancel: [];
  voiceDismiss: [];
  recall: [];
  focus: [focused: boolean];
  /** Use the chat suggestion: send it as it is, or put it in the box to change first. */
  suggestion: [text: string, how: 'send' | 'fill'];
  /** Hide the request cost warning for this draft. */
  dismissCost: [];
}>();

const id = useId();
const area = ref<HTMLTextAreaElement | null>(null);
const mirror = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const cameraInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
/** The text needs more than one line: the box stacks (only matters on a short, wide screen) until it is emptied. */
const stacked = ref(false);

/** The text cut at each chip, so the mirror can mark them. */
const segments = computed(() => {
  const out: { text: string; chip: boolean }[] = [];
  let rest = props.text;
  const tokens = [...props.tokens].sort((a, b) => b.length - a.length);
  while (rest !== '') {
    let best: { at: number; token: string } | undefined;
    for (const token of tokens) {
      const at = rest.indexOf(token);
      if (at !== -1 && (best === undefined || at < best.at)) { best = { at, token }; }
    }
    if (best === undefined) { out.push({ text: rest, chip: false }); break; }
    if (best.at > 0) { out.push({ text: rest.slice(0, best.at), chip: false }); }
    out.push({ text: best.token, chip: true });
    rest = rest.slice(best.at + best.token.length);
  }
  return out;
});

const recording = computed(() => props.voice.state === 'recording');
/** The chat suggestion, while the box is empty and holds nothing else to send. */
const offered = computed(() => (props.suggestion !== undefined && props.suggestion !== '' && props.text === '' && !props.canSend && !props.editing ? props.suggestion : undefined));
const activeId = computed(() => (props.picker.open && props.picker.items.length > 0 ? `${id}-picker-${props.picker.active}` : undefined));

function fit(): void {
  const el = area.value;
  if (el === null) { return; }
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
  stack(el);
  if (mirror.value !== null) { mirror.value.scrollTop = el.scrollTop; }
}

/** Stack the box once the text needs a second line; unstack only when it is empty again (no flip-flop as it wraps). */
function stack(el: HTMLTextAreaElement): void {
  if (props.text === '' && el.value === '') { stacked.value = false; return; }
  if (stacked.value) { return; }
  const style = getComputedStyle(el);
  const line = Number.parseFloat(style.lineHeight) || 24;
  const padding = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  if (el.value.includes('\n') || el.scrollHeight - padding > line * 1.5) {
    stacked.value = true;
    // its width changes, so its height is measured again once laid out
    void nextTick(fit);
  }
}

function onInput(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLTextAreaElement)) { return; }
  emit('input', el.value, el.selectionStart);
  fit();
}

function onCaret(): void {
  const el = area.value;
  if (el !== null) { emit('caret', el.selectionStart); }
}

function onKey(event: KeyboardEvent): void {
  if (props.picker.open) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      emit('pickerMove', event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && props.picker.items.length > 0 && !event.isComposing) {
      event.preventDefault();
      emit('pick', props.picker.items[props.picker.active]);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      emit('pickerDismiss');
      return;
    }
  }
  if (event.key === 'Escape' && (props.reply !== undefined || props.editing)) {
    event.stopPropagation();
    if (props.editing) { emit('cancelEdit'); } else { emit('clearReply'); }
    return;
  }
  if (offered.value !== undefined && event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    emit('suggestion', offered.value, 'fill');
    return;
  }
  if (offered.value !== undefined && enterSends(event, props.touch)) {
    event.preventDefault();
    if (!props.sending) { emit('suggestion', offered.value, 'send'); }
    return;
  }
  if (event.key === 'ArrowUp' && props.text === '' && !event.shiftKey) {
    event.preventDefault();
    emit('recall');
    return;
  }
  if (enterSends(event, props.touch)) {
    event.preventDefault();
    if (props.canSend && !props.sending) { emit('send'); }
  }
}

/** Send: the draft, or the chat suggestion while the box is empty. */
function onSend(): void {
  if (offered.value !== undefined) { emit('suggestion', offered.value, 'send'); return; }
  emit('send');
}

function onPaste(event: ClipboardEvent): void {
  if (!props.canAttach) { return; }
  const files = [...(event.clipboardData?.files ?? [])];
  if (files.length > 0) {
    event.preventDefault();
    emit('attach', files);
  }
}

function onDrop(event: DragEvent): void {
  dragging.value = false;
  if (!props.canAttach) { return; }
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length > 0) { emit('attach', files); }
}

function onPhoto(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLInputElement) || el.files === null) { return; }
  const [file] = [...el.files];
  if (file !== undefined) { emit('photo', file); }
  el.value = '';
}

/** The staged file a Replace is for: the next file picked takes its place. */
let replacing: number | undefined;
function replaceFile(id: number): void {
  replacing = id;
  fileInput.value?.click();
}

function onPicked(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLInputElement) || el.files === null) { return; }
  if (replacing !== undefined && el.files.length > 0) { emit('removeFile', replacing); }
  replacing = undefined;
  emit('attach', [...el.files]);
  el.value = '';
}

watch(() => props.text, () => { void nextTick(fit); });
watch(() => props.caretRequest, (caret) => {
  if (caret === undefined) { return; }
  void nextTick(() => {
    const el = area.value;
    if (el === null) { return; }
    el.focus();
    el.setSelectionRange(caret, caret);
  });
});
onMounted(fit);

defineExpose({ focus: () => { area.value?.focus(); } });
</script>

<template>
  <div class="composer" :class="{ dragging }" data-testid="composer" @dragover.prevent="dragging = canAttach" @dragleave="dragging = false" @drop.prevent="onDrop">
    <UiAboveInput v-if="picker.open && picker.kind" class="picker-slot" :max="360">
      <PickerList
        :id="`${id}-picker`" :items="picker.items" :active="picker.active" :loading="picker.loading" :kind="picker.kind"
        @pick="emit('pick', $event)" @hover="emit('pickerHover', $event)"
      />
    </UiAboveInput>
    <UiAboveInput v-else-if="costWarning" class="cost-slot" :max="240">
      <CostWarning :warning="costWarning" @dismiss="emit('dismissCost')" />
    </UiAboveInput>

    <div v-if="editing" class="strip edit" data-testid="edit-strip">
      <UiIcon name="edit" :size="14" />
      <span class="strip-text">Editing. Sending undoes this turn and everything after it.</span>
      <UiIconButton size="sm" icon="x" label="Stop editing" @click="emit('cancelEdit')" />
    </div>
    <div v-else-if="reply" class="strip" data-testid="reply-strip">
      <UiIcon name="reply" :size="14" />
      <span class="strip-text"><strong>{{ reply.author }}</strong> {{ reply.excerpt }}</span>
      <UiIconButton size="sm" icon="x" label="Don't reply" @click="emit('clearReply')" />
    </div>

    <div v-if="hint" class="hint" data-testid="command-hint">
      <span class="hint-name">/{{ hint.command.name }}</span>
      <span v-for="(arg, i) in hint.command.args" :key="arg.name" class="hint-arg" :class="{ current: i === hint.current }" :title="arg.hint">
        {{ arg.name }}<span v-if="!arg.required" class="optional"> (optional)</span>
      </span>
      <span v-if="hint.command.args[hint.current]" class="hint-help">{{ hint.command.args[hint.current]?.hint }}</span>
      <span v-if="hint.command.unavailable !== undefined" class="hint-off" data-testid="command-unavailable">Can't be used now: {{ hint.command.unavailable }}</span>
    </div>

    <FileChips
      v-if="files.length > 0" class="files" :files="files" :can-mark="canMark" @remove="emit('removeFile', $event)" @retry="emit('retryFile', $event)"
      @markup="emit('markupFile', $event)" @replace="replaceFile"
    />

    <div v-if="voice.problem !== ''" class="strip warn" role="alert">
      <UiIcon name="warning" :size="14" />
      <span class="strip-text">{{ voice.problem }}</span>
      <UiIconButton size="sm" icon="x" label="Dismiss" @click="emit('voiceDismiss')" />
    </div>

    <div v-if="voice.heard !== '' && (recording || voice.state === 'transcribing')" class="strip heard" aria-live="polite" data-testid="heard">
      <UiIcon name="mic" :size="14" />
      <span class="heard-text">{{ voice.heard }}</span>
    </div>

    <div class="box" :class="{ stacked }" data-testid="composer-box">
      <div class="field">
        <div ref="mirror" class="mirror" aria-hidden="true"><template v-for="(segment, i) in segments" :key="i"><mark v-if="segment.chip" class="chip">{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template>&#8203;</div>
        <textarea
          ref="area" class="input" :class="{ suggested: offered !== undefined }" :value="text" rows="1" :placeholder="offered ?? placeholder" aria-label="Message"
          :aria-describedby="offered === undefined ? undefined : `${id}-suggestion`" :aria-expanded="picker.open ? 'true' : 'false'"
          role="combobox" aria-autocomplete="list" :aria-controls="picker.open ? `${id}-picker` : undefined" :aria-activedescendant="activeId"
          enterkeyhint="send" data-testid="composer-input"
          @input="onInput" @keydown="onKey" @keyup="onCaret" @click="onCaret" @select="onCaret" @paste="onPaste" @scroll="fit"
          @focus="emit('focus', true)" @blur="emit('focus', false)"
        />
        <span v-if="offered !== undefined" :id="`${id}-suggestion`" class="sr-only" data-testid="composer-suggestion">
          Suggested message: {{ offered }}. {{ touch ? 'Send sends it.' : 'Enter sends it; Tab puts it in the box to change first.' }}
        </span>
      </div>
      <div class="tools">
        <div class="left">
          <template v-if="canAttach">
            <input ref="fileInput" class="sr-only" type="file" multiple tabindex="-1" aria-hidden="true" @change="onPicked" />
            <UiIconButton icon="paperclip" label="Attach files" data-testid="attach" @click="fileInput?.click()" />
            <template v-if="canMark && touch">
              <input ref="cameraInput" class="sr-only" type="file" accept="image/*" capture="environment" tabindex="-1" aria-hidden="true" data-testid="camera-input" @change="onPhoto" />
              <UiIconButton icon="camera" label="Take a photo" data-testid="camera" @click="cameraInput?.click()" />
            </template>
            <UiIconButton v-if="canMark && canScreenshot" icon="monitor" label="Screenshot a page" data-testid="screenshot" @click="emit('screenshot')" />
          </template>
          <template v-if="voice.available">
            <UiIconButton v-if="!recording && voice.state !== 'transcribing'" icon="mic" label="Dictate" data-testid="mic" @click="emit('voiceStart')" />
            <span v-else-if="recording" class="recording" data-testid="recording">
              <span class="rec-dot" aria-hidden="true" />
              <span class="rec-time">{{ formatDuration(Math.max(0, now - voice.startedAt)) }}</span>
              <UiIconButton size="sm" icon="x" label="Discard recording" @click="emit('voiceCancel')" />
              <UiIconButton size="sm" icon="check" label="Stop and transcribe" @click="emit('voiceStop')" />
            </span>
            <span v-else class="transcribing">Transcribing…</span>
          </template>
          <button
            v-if="replyAll.shown" type="button" class="reply-all" :aria-pressed="replyAll.on ? 'true' : 'false'" data-testid="reply-all"
            @click="emit('replyAll', !replyAll.on)"
          >
            Reply all
          </button>
        </div>
        <div class="right">
          <RunControl :controls="controls" :running="running" :paused="paused" :stopping="stopping" :immediate="immediateStop" @control="(verb, runs) => emit('control', verb, runs)" />
          <UiIconButton
            class="send" :class="{ ready: canSend || offered !== undefined }" icon="arrow-up" :disabled="(!canSend && offered === undefined) || sending"
            :label="offered !== undefined ? `Send the suggestion: ${offered}` : editing ? 'Save and resend' : touch ? 'Send' : 'Send (Enter; Shift+Enter for a new line)'"
            data-testid="send" @click="onSend"
          />
        </div>
      </div>
    </div>
    <p v-if="note !== '' || answerers !== ''" class="answerers" data-testid="answerers">{{ note || answerers }}</p>
  </div>
</template>

<style scoped>
.composer { position: relative; display: grid; gap: var(--space-2); min-width: 0; }

.strip { display: flex; align-items: center; gap: var(--space-2); min-width: 0; padding: 2px 2px 2px var(--space-3); border-left: 3px solid var(--accent); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text-dim); font-size: var(--text-sm); animation: ui-rise-in var(--fast) var(--ease); }
.strip.edit { border-left-color: var(--warn); }
.strip.warn { border-left-color: var(--warn); color: var(--text); }
.strip.heard { align-items: flex-start; padding-block: var(--space-1); color: var(--text); }
.heard-text { flex: 1; min-width: 0; max-height: 6lh; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-style: italic; }
.strip-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hint { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); padding: 0 var(--space-2); font-size: var(--text-sm); color: var(--text-faint); }
.hint-name { font-family: var(--mono); color: var(--text-dim); }
.hint-off { color: var(--warn); }
.hint-arg { padding: 0 6px; border-radius: var(--radius-sm); font-family: var(--mono); }
.hint-arg.current { background: var(--accent-soft); color: var(--accent); }
.optional { font-family: var(--font); }
.hint-help { flex-basis: 100%; font-size: var(--text-xs); }
.box {
  display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-2) var(--space-1); border: 1px solid var(--border-strong); border-radius: var(--radius-xl);
  background: var(--surface); box-shadow: var(--shadow-sm); transition: border-color var(--fast) var(--ease), box-shadow var(--fast) var(--ease);
}
.box:focus-within { border-color: var(--accent); box-shadow: var(--ring); }
.dragging .box { border-style: dashed; border-color: var(--accent); background: var(--accent-soft); }
.field { position: relative; display: grid; min-width: 0; }
.mirror, .input {
  grid-area: 1 / 1; margin: 0; padding: var(--space-2) var(--space-2); border: 0; font: inherit; font-size: 16px; line-height: 1.5; letter-spacing: normal;
  white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; tab-size: 4;
}
.mirror { color: transparent; pointer-events: none; overflow: hidden; max-height: 50dvh; max-height: min(50dvh, 30cqh); }
.chip { color: transparent; background: var(--accent-soft-strong); border-radius: 4px; box-shadow: 0 0 0 1px var(--accent-soft-strong); }
.input { position: relative; min-height: 40px; max-height: 50vh; max-height: 50dvh; max-height: min(50dvh, 30cqh); resize: none; overflow-y: auto; background: transparent; color: var(--text); caret-color: var(--accent); }
.input:focus { outline: none; }
.input::placeholder { color: var(--text-faint); }
/* a chat suggestion stands out from the usual hint a little, so it reads as something to send */
.input.suggested::placeholder { color: var(--text-dim); }
.tools { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; }
.left, .right { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.left { flex-wrap: wrap; }
.right { flex: none; }
.send { border-radius: var(--radius-full); transition: background-color var(--fast) var(--ease), color var(--fast) var(--ease), transform var(--fast) var(--spring); }
.send.ready { background: var(--accent); color: var(--on-accent); }
.send.ready:hover { background: var(--accent-hover); }
.send.ready:active { transform: scale(0.94); }
.reply-all { height: 32px; padding: 0 var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-full); background: transparent; color: var(--text-dim); font-size: var(--text-sm); }
.reply-all[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.recording { display: inline-flex; align-items: center; gap: var(--space-1); padding-left: var(--space-2); color: var(--danger); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.rec-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--danger); animation: ui-pulse 1s var(--ease-in-out) infinite; }
.transcribing { padding: 0 var(--space-2); color: var(--text-dim); font-size: var(--text-sm); }
.answerers { margin: 0; padding: 0 var(--space-3); color: var(--text-faint); font-size: var(--text-xs); }
/* a short screen (a phone on its side, or upright with its keyboard up): the who-answers line goes, so the thread keeps its height */
@media (max-height: 499.98px) {
  .answerers { display: none; }
}
/* short and wide (a phone on its side): a one-line message sits beside its tools to save a row; a longer one stacks.
   An upright phone with its keyboard up is short too, but too narrow to share a row without squishing the text. */
@media (max-height: 499.98px) and (min-width: 600px) {
  .box:not(.stacked) { grid-template-columns: minmax(0, 1fr) auto; align-items: end; }
}
</style>
