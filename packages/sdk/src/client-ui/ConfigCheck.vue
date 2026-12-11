<script setup lang="ts">
/**
 * A "Test connection" or "Check" button as a config row: `run` calls the system (a config action) and says how it
 * went (`CheckOutcome`); the row shows it working, then a status chip with the outcome's title and line. A failure
 * that throws is shown in words. `disabled` with `waitFor` says what to fill in first. `outcome` shows one already known.
 * The chip says `Connected` when it worked; a check that isn't of a connection names its own word with `success`
 * (`Works`, `Ready`, `Found`), and `failure` its word when it didn't (`Error` otherwise). An outcome's own `label` wins.
 */
import { computed, ref, watch } from 'vue';
import { checkChip, type CheckOutcome } from './config-kit.ts';
import { useConfigParts } from './config-parts.ts';
import ConfigStatus from './ConfigStatus.vue';
import { problemText } from './problems.ts';

const props = withDefaults(defineProps<{
  run: () => Promise<CheckOutcome>; label?: string; about?: string; disabled?: boolean; waitFor?: string; outcome?: CheckOutcome | undefined;
  success?: string | undefined; failure?: string | undefined; testid?: string;
}>(), { label: 'Test connection', about: '', disabled: false, waitFor: '', outcome: undefined, success: undefined, failure: undefined, testid: 'config-check' });
const emit = defineEmits<{ checked: [outcome: CheckOutcome] }>();
const { Button } = useConfigParts();

const running = ref(false);
const shown = ref<CheckOutcome | undefined>(props.outcome);
watch(() => props.outcome, (known) => { shown.value = known; });
const chip = computed(() => (shown.value === undefined ? undefined : checkChip(shown.value, { success: props.success, failure: props.failure })));

async function check(): Promise<void> {
  running.value = true;
  try {
    shown.value = await props.run();
  } catch (error) {
    shown.value = { ok: false, title: 'The check failed', detail: problemText(error, error instanceof Error ? error.message : 'Something went wrong. Try again.') };
  } finally {
    running.value = false;
  }
  emit('checked', shown.value);
}
</script>

<template>
  <div class="config-check" :data-testid="testid" :data-outcome="running ? 'running' : shown === undefined ? 'none' : shown.ok ? 'ok' : 'failed'">
    <div class="line">
      <component :is="Button" variant="secondary" icon="refresh" :loading="running" :disabled="disabled || running" data-testid="config-check-run" @click="check">{{ label }}</component>
      <ConfigStatus v-if="running" status="checking" />
      <ConfigStatus v-else-if="chip !== undefined" :status="chip.status" :label="chip.label" />
      <span v-if="disabled && waitFor !== ''" class="wait">{{ waitFor }}</span>
      <span v-else-if="shown === undefined && !running && about !== ''" class="wait">{{ about }}</span>
    </div>
    <div v-if="shown !== undefined && !running" class="outcome" :class="shown.ok ? 'ok' : 'failed'" role="status" data-testid="config-check-outcome">
      <strong class="title">{{ shown.title }}</strong>
      <span v-if="shown.detail" class="detail">{{ shown.detail }}</span>
    </div>
  </div>
</template>

<style scoped>
.config-check { display: grid; gap: var(--space-2); min-width: 0; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.wait { color: var(--text-dim); font-size: var(--text-sm); }
.outcome { display: grid; gap: 2px; padding: var(--space-2) var(--space-3); border-radius: var(--radius); font-size: var(--text-sm); overflow-wrap: anywhere; }
.outcome.ok { background: var(--ok-soft); }
.outcome.failed { background: var(--danger-soft); }
.title { font-weight: var(--weight-medium); }
.detail { color: var(--text-dim); }
</style>
