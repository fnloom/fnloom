<script setup lang="ts">
/**
 * A limit that stopped something, said once the same way everywhere (the stopped turn, a subagent's card, the error
 * box): "Stopped: turn time (10 min)" with what can be done right there. A person who may change it gets the main
 * action, carrying on at once with more ("Continue with more time"), and "Change limit", a small dialog with the
 * allowed range and "just this once" or "from now on" (`LimitDialog`); a limit set on another page links there for an
 * admin. A person who may not sees who can change it and can ask for more. Every kind of limit has its actions
 * (`core/limits.ts`, `LIMIT_INFO`).
 */
import { limitActions, type LimitHit } from '@fnloom/core';
import { computed, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { UiButton, UiIcon } from '../../../ui/index.ts';
import { carryOnLabel, changedHere, changerLine, limitPage, moreOf, stoppedLine, type LimitChoice } from '../../logic/limits.ts';
import LimitDialog from './LimitDialog.vue';

const props = withDefaults(defineProps<{
  limit: LimitHit;
  /** The person may change this limit (theirs, within the ceilings, or an admin). */
  mayChange: boolean;
  /** The person is an admin (a limit set on another page links there). */
  admin?: boolean;
  /** A change is on its way. */
  busy?: boolean;
  /** A smaller look, inside a card. */
  compact?: boolean;
}>(), { admin: false, busy: false, compact: false });

const emit = defineEmits<{ apply: [choice: LimitChoice]; request: [] }>();

const actions = computed(() => limitActions(props.limit, props.mayChange));
/** Carrying on with more: the turn continues, the subagent resumes. */
const carries = computed(() => actions.value.includes('continue') || actions.value.includes('resume'));
const changes = computed(() => props.mayChange && changedHere(props.limit.kind) && actions.value.includes('change'));
const page = computed(() => (props.admin ? limitPage(props.limit) : undefined));
const asks = computed(() => actions.value.includes('request'));
const dialog = ref(false);
const requested = ref(false);

function carryOn(): void {
  emit('apply', { value: moreOf(props.limit), for: 'once', carryOn: true });
}

function request(): void {
  requested.value = true;
  emit('request');
}
</script>

<template>
  <div class="limit" :class="{ compact }" role="status" data-testid="limit-notice" :data-kind="limit.kind">
    <p class="line"><UiIcon name="clock" :size="14" /><span data-testid="limit-stopped">{{ stoppedLine(limit) }}.</span></p>
    <p v-if="!mayChange" class="who" data-testid="limit-who">{{ changerLine(limit) }}</p>
    <div class="actions">
      <UiButton v-if="carries" size="sm" variant="primary" icon="play" :disabled="busy" data-testid="limit-carry-on" @click="carryOn">{{ carryOnLabel(limit.kind) }}</UiButton>
      <UiButton v-if="changes" size="sm" variant="ghost" icon="settings" :disabled="busy" data-testid="limit-change" @click="dialog = true">Change limit</UiButton>
      <RouterLink v-if="page !== undefined" class="page" :to="page" data-testid="limit-page">Change it in settings</RouterLink>
      <UiButton v-if="asks" size="sm" variant="ghost" icon="bell" :disabled="busy || requested" data-testid="limit-request" @click="request">{{ requested ? 'Asked' : 'Request more' }}</UiButton>
    </div>
    <LimitDialog v-if="changes" v-model:open="dialog" :limit="limit" :busy="busy" @apply="emit('apply', $event)" />
  </div>
</template>

<style scoped>
.limit { display: grid; gap: var(--space-1); min-width: 0; }
.line { display: flex; align-items: center; gap: var(--space-1); margin: 0; font-weight: var(--weight-medium); }
.line > :first-child { color: var(--warn); flex: none; }
.who { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.page { color: var(--accent); font-size: var(--text-sm); }
.compact .line { font-size: var(--text-sm); }
</style>
