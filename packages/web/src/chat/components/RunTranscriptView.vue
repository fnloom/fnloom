<script setup lang="ts">
/**
 * An agent run's transcript (a saved llm fn, a system's agent), reviewed like a chat: its status, cost and models; the
 * prompt it was given (folded); every message in order (the args it was asked with, each model turn, each fn's reply)
 * drawn by the LLM call view's `LlmMessageList`, with each fn call's outcome under the call (`TranscriptCallOutcome`:
 * status, approval and who gave it, cost, result or error; its run opens with `run`); fn calls no message names yet
 * (while it runs) after them; and its answer or error. Read-only.
 */
import { isSettled, type Json, type LlmToolCall, type RunId, type RunTranscript, type TranscriptCall } from '@fnloom/core';
import { computed } from 'vue';
import { usePickerSources } from '../../components/pickers/sources.ts';
import { useActorNames } from '../../state/actor-names.ts';
import { formatCost } from '../logic/format.ts';
import { STATUS_LOOK } from '../logic/runs.ts';
import LlmMessageList from './LlmMessageList.vue';
import RunDot from './RunDot.vue';
import TranscriptCallOutcome from './TranscriptCallOutcome.vue';
import ModelName from './ModelName.vue';

const props = defineProps<{ transcript: RunTranscript }>();
const emit = defineEmits<{ run: [id: RunId] }>();

/** Roles in plain words: a fn's reply, never a "tool". */
const ROLES = { system: 'Prompt', user: 'Asked', assistant: 'Model', tool: 'Fn reply' } as const;

const t = computed(() => props.transcript);
/** Its models, each once (a router with each model it picked); the ones the hub hides left out. */
const models = computed(() => [...new Map(t.value.llmCalls.filter((call) => call.model !== '').map((call) => [`${call.model}/${call.routedTo ?? ''}`, call])).values()]);
const byTool = computed(() => new Map(t.value.calls.map((call) => [call.toolCallId, call])));
/** Fn calls no message names (the conversation isn't kept yet while it runs). */
const named = computed(() => new Set(t.value.messages.flatMap((m) => (m.toolCalls ?? []).map((tool) => tool.id))));
const loose = computed(() => t.value.calls.filter((call) => !named.value.has(call.toolCallId)));
/** The fn call a tool call made, as a list of none or one (to draw it only when known). */
const callsOf = (tool: LlmToolCall): TranscriptCall[] => { const call = byTool.value.get(tool.id); return call === undefined ? [] : [call]; };
const talked = computed(() => t.value.messages.some((m) => m.role !== 'system'));

const { nameOf } = useActorNames(usePickerSources().source('person'), () => t.value.calls.flatMap((call) => (call.approval === undefined ? [] : [call.approval.approver])));

/** A value as text: a string as it is, anything else as JSON. */
function text(value: Json | undefined): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
}
</script>

<template>
  <div class="transcript" data-testid="run-transcript" :data-status="t.status">
    <div class="status">
      <RunDot :status="t.status" :size="10" />
      <span class="word">{{ STATUS_LOOK[t.status].word }}</span>
      <span class="dim">· {{ formatCost(t.cost) }}</span>
      <span v-if="models.length > 0" class="dim" data-testid="transcript-models">· <template v-for="(call, i) in models" :key="call.id">{{ i > 0 ? ', ' : '' }}<ModelName :model="call.model" :routed-to="call.routedTo" /></template></span>
      <span v-if="t.llmCalls.length > 0" class="dim">· {{ t.llmCalls.length }} model {{ t.llmCalls.length === 1 ? 'turn' : 'turns' }}</span>
    </div>

    <details v-if="t.prompt" class="prompt" data-testid="transcript-prompt">
      <summary>Prompt</summary>
      <pre class="text">{{ t.prompt }}</pre>
    </details>

    <section class="section" data-testid="transcript-messages">
      <LlmMessageList v-if="talked" :messages="t.messages" hide-system :role-labels="ROLES">
        <template #call="{ tool }">
          <TranscriptCallOutcome v-for="call in callsOf(tool)" :key="call.toolCallId" :call="call" :name-of="nameOf" @run="emit('run', $event)" />
        </template>
      </LlmMessageList>
      <p v-else-if="loose.length === 0" class="dim">{{ isSettled(t.status) ? 'No messages were kept.' : 'Nothing yet.' }}</p>
    </section>

    <section v-if="loose.length > 0" class="section" data-testid="transcript-calls">
      <h4 class="label">Fn calls</h4>
      <TranscriptCallOutcome v-for="call in loose" :key="call.toolCallId" :call="call" :name-of="nameOf" with-fn @run="emit('run', $event)" />
    </section>

    <section v-if="t.error" class="section answer failed" data-testid="transcript-error">
      <h4 class="label">Failed</h4>
      <p class="error">{{ t.error }}</p>
    </section>
    <section v-else-if="t.answer !== undefined" class="section answer" data-testid="transcript-answer">
      <h4 class="label">Answer</h4>
      <pre class="text">{{ text(t.answer) }}</pre>
    </section>
  </div>
</template>

<style scoped>
.transcript { display: grid; gap: var(--space-3); min-width: 0; }
.status { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
.word { font-weight: var(--weight-strong); }
.dim { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
.prompt { padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.prompt summary { cursor: pointer; color: var(--text-dim); font-size: var(--text-sm); font-weight: var(--weight-medium); }
.prompt[open] summary { margin-bottom: var(--space-2); }
.section { display: grid; gap: var(--space-2); min-width: 0; }
.label { margin: 0; color: var(--text-faint); font-size: var(--text-xs); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.text { margin: 0; font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow-y: auto; }
.error { margin: 0; color: var(--danger); font-size: var(--text-sm); overflow-wrap: anywhere; }
.answer { padding: var(--space-2) var(--space-3); border-left: 3px solid var(--ok); border-radius: var(--radius-sm); background: var(--surface-2); }
.answer.failed { border-left-color: var(--danger); }
</style>
