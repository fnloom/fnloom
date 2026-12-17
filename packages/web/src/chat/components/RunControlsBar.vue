<script setup lang="ts">
/**
 * One run's own Stop, Pause and Resume, wherever the run shows (its details panel or sheet, the run page, the runs
 * browser, a chat card, a background chip's menu). Only what the hub says the person may do shows (`runControls`: the
 * run's own person or an admin, and only verbs its fn allows in the state it is in), with what Stop also stops (the
 * calls still going under it, its subagents) and what Pause leaves going. Pressed, the button reads "Stopping…" until
 * the run has stopped, then the bar says "Stopped by you". A run someone else stopped says so. Outside the app (no
 * stores) it shows nothing.
 */
import { isSettled, type Run, type RunId, type RunStatus } from '@fnloom/core';
import { computed, watch } from 'vue';
import { UiButton } from '../../ui/index.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { controlledWords, pauseNote, stopNote } from '../../runs/control-words.ts';
import type { RunControlVerb } from '../../runs/controls.ts';

const props = withDefaults(defineProps<{
  run: RunId;
  status: RunStatus;
  /** Who stopped or paused it, from its record, when the place has it (`Run.stopped`). */
  stopped?: Run['stopped'];
  /** A tighter bar (a card's foot, a chip's menu). */
  compact?: boolean;
  /** Say why when the person may not act on it (not theirs): the details do; a card stays quiet. */
  explain?: boolean;
}>(), { stopped: undefined, compact: false, explain: false });
const emit = defineEmits<{ acted: [verb: RunControlVerb] }>();

const stores = useStoresIfAny();
const state = computed(() => stores?.runControls.state(props.run));
const controls = computed(() => state.value?.controls);
const settled = computed(() => isSettled(props.status));
const me = computed(() => stores?.session.user.value?.id);
/** The verb under way: asked and not yet answered, or accepted and not yet arrived. */
const busy = computed(() => state.value?.asking ?? state.value?.pending);
/** The verbs the person may press now (the hub's word, for the run as it is now). */
const offers = computed(() => {
  const c = controls.value;
  if (c === undefined || settled.value || c.run !== props.run) { return { cancel: false, pause: false, resume: false }; }
  return { cancel: c.cancel, pause: c.pause && props.status !== 'paused', resume: c.resume && props.status === 'paused' };
});
const offering = computed(() => offers.value.cancel || offers.value.pause || offers.value.resume || busy.value !== undefined);
const note = computed(() => {
  const c = controls.value;
  if (c === undefined || busy.value !== undefined || settled.value) { return ''; }
  return [offers.value.cancel ? stopNote(c.children) : '', offers.value.pause ? pauseNote(c.children) : ''].filter((one) => one !== '').join(' ');
});
const words = computed(() => (state.value === undefined ? '' : controlledWords(state.value, controls.value?.stopped ?? props.stopped, props.status, me.value)));
const problem = computed(() => state.value?.problem ?? '');
/** Why the person can't act on a run that is going (it isn't theirs). */
const why = computed(() => (props.explain && !settled.value && controls.value !== undefined && !controls.value.may ? controls.value.reason ?? '' : ''));
const shown = computed(() => offering.value || words.value !== '' || problem.value !== '' || why.value !== '');

// a going run's controls are read when it shows and as it changes state; a settled one needs nothing more
watch(() => [props.run, props.status] as const, ([run, status]) => {
  stores?.runControls.heard(run, status);
  if (!isSettled(status)) { void stores?.runControls.load(run); }
}, { immediate: true });

async function act(verb: RunControlVerb): Promise<void> {
  if (stores === undefined) { return; }
  if (await stores.runControls.act(props.run, verb)) { emit('acted', verb); }
}
</script>

<template>
  <div v-if="shown" class="run-controls" :class="{ compact }" data-testid="run-controls" :data-controls-run="run">
    <div v-if="offering" class="buttons">
      <UiButton
        v-if="offers.cancel || busy === 'cancel'" size="sm" variant="danger" icon="stop" :loading="busy === 'cancel'" :disabled="busy !== undefined"
        data-testid="run-control-stop" @click="act('cancel')"
      >
        {{ busy === 'cancel' ? 'Stopping…' : 'Stop' }}
      </UiButton>
      <UiButton
        v-if="offers.pause || busy === 'pause'" size="sm" variant="secondary" icon="pause" :loading="busy === 'pause'" :disabled="busy !== undefined"
        data-testid="run-control-pause" @click="act('pause')"
      >
        {{ busy === 'pause' ? 'Pausing…' : 'Pause' }}
      </UiButton>
      <UiButton
        v-if="offers.resume || busy === 'resume'" size="sm" variant="secondary" icon="play" :loading="busy === 'resume'" :disabled="busy !== undefined"
        data-testid="run-control-resume" @click="act('resume')"
      >
        {{ busy === 'resume' ? 'Resuming…' : 'Resume' }}
      </UiButton>
    </div>
    <p v-if="note !== ''" class="note" data-testid="run-control-note">{{ note }}</p>
    <p v-if="words !== '' && busy === undefined" class="words" role="status" data-testid="run-controlled">{{ words }}</p>
    <p v-if="problem !== ''" class="problem" role="alert" data-testid="run-control-problem">{{ problem }}</p>
    <p v-if="why !== ''" class="note" data-testid="run-control-why">{{ why }}</p>
  </div>
</template>

<style scoped>
.run-controls { display: grid; gap: var(--space-2); min-width: 0; }
.buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.note, .words, .problem { margin: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.note { color: var(--text-dim); }
.words { color: var(--text-dim); font-weight: var(--weight-medium); }
.problem { color: var(--danger); }
.compact { gap: var(--space-1); }
.compact .note, .compact .words, .compact .problem { font-size: var(--text-xs); }
</style>
