<script setup lang="ts">
/**
 * One fn call of a transcript, as it went: its status, the approval it waited on (and who gave it), its cost, and its
 * result or error; `Open run` opens its run. `withFn` adds its fn's name and its args (a call no message names yet).
 */
import type { RunId, TranscriptCall } from '@fnloom/core';
import type { NameOf } from '../../state/actor-names.ts';
import { UiBadge, UiButton, UiDataView, type Tone } from '../../ui/index.ts';
import { formatCost } from '../logic/format.ts';
import { pillTarget } from '../../fns/logic/pill.ts';
import { humanize } from '../logic/labels.ts';
import { STATUS_LOOK } from '../logic/runs.ts';
import RunDot from './RunDot.vue';

withDefaults(defineProps<{ call: TranscriptCall; nameOf: NameOf; withFn?: boolean }>(), { withFn: false });
const emit = defineEmits<{ run: [id: RunId] }>();

/** How an approval's status looks. */
function approvalTone(status: string): Tone {
  return status === 'approved' ? 'ok' : status === 'pending' ? 'warn' : 'danger';
}

</script>

<template>
  <div class="outcome" data-testid="transcript-call" :data-fn="call.fn" :data-status="call.status">
    <div class="line">
      <RunDot v-if="call.status" :status="call.status" />
      <span v-if="withFn" class="fn" :title="call.fn" data-testid="transcript-call-fn">{{ pillTarget(call.fn).label }}</span>
      <span>{{ call.status ? STATUS_LOOK[call.status].word : 'Asked' }}</span>
      <UiBadge v-if="call.approval" :tone="approvalTone(call.approval.status)" data-testid="transcript-approval">
        {{ humanize(call.approval.status) }} by {{ nameOf(call.approval.approver) }}
      </UiBadge>
      <span v-if="call.cost" class="dim">{{ formatCost(call.cost) }}</span>
      <UiButton v-if="call.run" size="sm" variant="ghost" icon="arrow-right" data-testid="transcript-call-run" @click="call.run && emit('run', call.run)">Open run</UiButton>
    </div>
    <UiDataView v-if="withFn && call.args !== undefined" :value="call.args" label="Args" compact :max-height="300" place="transcript-args" />
    <p v-if="call.error" class="error" data-testid="transcript-call-error">{{ call.error }}</p>
    <pre v-else-if="typeof call.result === 'string'" class="result" data-testid="transcript-call-result">{{ call.result }}</pre>
    <UiDataView v-else-if="call.result !== undefined" :value="call.result" label="Result" compact :max-height="300" place="transcript-result" data-testid="transcript-call-result" />
  </div>
</template>

<style scoped>
.outcome { display: grid; gap: var(--space-1); justify-self: stretch; min-width: 0; padding: var(--space-2); border-radius: var(--radius-sm); background: var(--surface); }
.line { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
.dim { color: var(--text-faint); }
.result { margin: 0; font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 300px; overflow-y: auto; }
.result { color: var(--text-dim); }
.error { margin: 0; color: var(--danger); font-size: var(--text-sm); overflow-wrap: anywhere; }
</style>
