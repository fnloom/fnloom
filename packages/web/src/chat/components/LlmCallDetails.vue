<script setup lang="ts">
/**
 * One LLM call, whole: model and provider, tokens, cost, time to first token and duration; what the model saw (the
 * system prompt, each message with the hub's tagged additions picked out, and the tools offered: `LlmMessageList`, which a
 * run's transcript shares); what the contextor
 * chose for it and how the window was split (the context inspector); what it answered
 * (text, reasoning, tool calls); and the raw JSON. Read-only and copyable. A tool that is a fn (`hub__fns_search` read
 * back to `hub/fns_search`), offered or called, and the fn a static `run` call names, is a `FnPill` that opens the fn modal.
 * A call the model got wrong (one the hub stopped mid-stream, a tool it wasn't offered) carries a calm note that it went
 * back to the model, with no bearing on the result: never an error. "Preparing" lists how the hub made the call's
 * request, step by step (`LlmInteraction.prep`; a turn's first call from the person's send): each step's start, its
 * time, and the steps it waited on, the slowest marked.
 */
import { fnOfStoredToolName, promptTokenCount, type LlmInteraction, type LlmToolCall, type QualifiedName } from '@fnloom/core';
import { computed, watchEffect } from 'vue';
import { UiBadge, UiDataView, UiTabs, fullTime, type TabItem } from '../../ui/index.ts';
import { formatCost, formatDuration, formatTokens } from '../logic/format.ts';
import { humanize } from '../logic/labels.ts';
import { callToolNames, toolCallFn as callFn, toolCallSlip, type LlmCallTab as Tab } from '../logic/inspect.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import FnPill from '../../fns/components/FnPill.vue';
import LlmMessageList from './LlmMessageList.vue';
import SelectionReportView from './SelectionReportView.vue';
import ModelName from './ModelName.vue';

const props = defineProps<{ call: LlmInteraction }>();

// a tool's name read back to its fn (the raw JSON keeps the model's name); a cut name is asked of the hub once
const stores = useStoresIfAny();
watchEffect(() => { void stores?.modelNames.resolve(callToolNames(props.call)); });
const cut = (name: string): QualifiedName | undefined => stores?.modelNames.known.value.get(name);
const fnOfToolName = (name: string): QualifiedName | undefined => fnOfStoredToolName(name, cut);
const toolCallFn = (tool: Pick<LlmToolCall, 'name' | 'arguments'>): QualifiedName | undefined => callFn(tool, cut);

/** The tab shown; a parent binds it to the URL so a refresh keeps it. */
const tab = defineModel<Tab>('tab', { default: 'saw' });
const tabs = computed<TabItem<Tab>[]>(() => [
  { value: 'saw', label: 'What it saw', count: props.call.request.messages.length },
  // what the contextor chose and how the window was split, when the hub saved it
  ...(props.call.selection === undefined ? [] : [{ value: 'context' as const, label: 'Context' }]),
  { value: 'tools', label: 'Tools', count: props.call.request.tools?.length ?? 0 },
  { value: 'answer', label: 'Answer' },
  { value: 'json', label: 'JSON' },
]);
const firstToken = computed(() => (props.call.firstTokenAt === undefined ? undefined : props.call.firstTokenAt - props.call.queuedAt));
/** How the request was made (`prep`): each step with its share of the whole, for its bar. */
const prep = computed(() => {
  const steps = props.call.prep ?? [];
  const total = Math.max(1, ...steps.map((step) => step.start + step.ms));
  const slowest = Math.max(0, ...steps.map((step) => step.ms));
  return { total, steps: steps.map((step) => ({ ...step, left: (step.start / total) * 100, width: Math.max(0.5, (step.ms / total) * 100), slow: step.ms === slowest && slowest > 0 })) };
});
const duration = computed(() => (props.call.startedAt === undefined || props.call.endedAt === undefined ? undefined : props.call.endedAt - props.call.startedAt));
/** The tools this call offered, by name: a call to any other went back to the model. */
const offered = computed(() => (props.call.request.tools ?? []).map((tool) => tool.name));
</script>

<template>
  <div class="call" data-testid="llm-call">
    <dl class="facts">
      <dt>Model</dt><dd data-testid="llm-call-model"><ModelName :model="call.model" :provider="call.provider" :routed-to="call.routedTo" hidden="Hidden" /><template v-if="call.model !== ''"> · <code>{{ call.routedTo === undefined ? call.model : `${call.model} → ${call.routedTo}` }}</code> · {{ call.provider }}</template></dd>
      <dt>Status</dt><dd><UiBadge :tone="call.status === 'done' ? 'ok' : call.status === 'failed' ? 'danger' : 'accent'">{{ humanize(call.status) }}</UiBadge></dd>
      <template v-if="call.usage"><dt>Tokens</dt><dd>{{ formatTokens(promptTokenCount(call.usage)) }} in · {{ formatTokens(call.usage.output) }} out<span v-if="call.usage.cached"> · {{ formatTokens(call.usage.cached) }} cached</span><span v-if="call.usage.cacheWrite"> · {{ formatTokens(call.usage.cacheWrite) }} written to cache</span><span v-if="call.usage.reasoning"> · {{ formatTokens(call.usage.reasoning) }} reasoning</span></dd></template>
      <dt>Cost</dt><dd data-testid="llm-cost">{{ formatCost(call.cost) }}</dd>
      <template v-if="firstToken !== undefined"><dt>First token</dt><dd>{{ formatDuration(firstToken) }}</dd></template>
      <template v-if="duration !== undefined"><dt>Took</dt><dd>{{ formatDuration(duration) }}</dd></template>
      <dt>Queued</dt><dd>{{ fullTime(call.queuedAt) }} · {{ call.priority }}</dd>
      <template v-if="prep.steps.length > 0">
        <dt>Preparing</dt>
        <dd>
          <details class="prep" data-testid="llm-call-prep">
            <summary>{{ formatDuration(prep.total) }} · {{ prep.steps.length }} steps</summary>
            <ol class="prep-steps">
              <li v-for="(step, index) in prep.steps" :key="index" :class="{ slow: step.slow, failed: step.failed }" :title="step.after ? `after ${step.after.join(', ')}` : 'started at once'">
                <code class="prep-name">{{ step.name }}</code>
                <span class="prep-bar"><span :style="{ left: `${step.left}%`, width: `${step.width}%` }" /></span>
                <span class="prep-time">{{ formatDuration(step.ms) }}</span>
              </li>
            </ol>
          </details>
        </dd>
      </template>
      <template v-if="call.error"><dt>Error</dt><dd class="error">{{ call.error }}</dd></template>
      <template v-if="call.prunedAt !== undefined"><dt>Removed</dt><dd data-testid="llm-call-pruned">What it saw and its answer were removed {{ fullTime(call.prunedAt) }}, past the time this hub keeps them. Its tokens, cost and timing stay.</dd></template>
    </dl>
    <UiTabs v-model="tab" :tabs="tabs" label="LLM call">
      <template #default="{ value }">
        <p v-if="value === 'saw' && call.prunedAt !== undefined" class="dim">Removed, past the time this hub keeps it.</p>
        <LlmMessageList v-else-if="value === 'saw'" :messages="call.request.messages" />
        <div v-else-if="value === 'context' && call.selection" class="pane"><SelectionReportView :report="call.selection" /></div>
        <ul v-else-if="value === 'tools'" class="tools">
          <li v-for="tool in call.request.tools ?? []" :key="tool.name">
            <p class="tool-head" data-testid="llm-tool"><template v-if="fnOfToolName(tool.name) === undefined"><strong>{{ tool.name }}</strong></template><template v-else><FnPill :name="fnOfToolName(tool.name) ?? ''" /><code class="tool-name">{{ tool.name }}</code></template></p>
            <p v-if="tool.description" class="dim">{{ tool.description }}</p>
          </li>
          <li v-if="(call.request.tools ?? []).length === 0" class="dim">{{ call.prunedAt === undefined ? 'No tools were offered.' : 'Removed, past the time this hub keeps it.' }}</li>
        </ul>
        <div v-else-if="value === 'answer'" class="answer">
          <template v-if="call.response">
            <p v-if="call.response.reasoning" class="reasoning">{{ call.response.reasoning }}</p>
            <pre class="text">{{ call.response.content }}</pre>
            <div v-for="tool in call.response.toolCalls ?? []" :key="tool.id" class="tool-call" data-testid="llm-tool-call"><code v-if="fnOfToolName(tool.name) === undefined" class="tool-name">{{ tool.name }}</code><FnPill v-if="toolCallFn(tool)" :name="toolCallFn(tool) ?? ''" /><p v-if="toolCallSlip(tool, offered) !== ''" class="slip" data-testid="llm-tool-slip">{{ toolCallSlip(tool, offered) }}</p><UiDataView class="args" :text="tool.arguments" label="Args" compact :max-height="240" place="llm-tool-args" /></div>
            <p class="dim">Stopped: {{ call.response.finishReason }}</p>
          </template>
          <p v-else-if="call.prunedAt !== undefined" class="dim">Removed, past the time this hub keeps it.</p>
          <p v-else class="dim">No answer yet.</p>
        </div>
        <UiDataView v-else :value="call" label="The call" place="llm-call" :max-height="520" data-testid="llm-call-json" />
      </template>
    </UiTabs>
  </div>
</template>

<style scoped>
.call { display: grid; gap: var(--space-4); min-width: 0; }
.facts { display: grid; grid-template-columns: minmax(90px, auto) minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; font-size: var(--text-sm); }
dt { color: var(--text-faint); }
dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.error { color: var(--danger); }
.prep summary { cursor: pointer; }
.prep-steps { display: grid; gap: 2px; margin: var(--space-2) 0 0; padding: 0; list-style: none; font-size: var(--text-xs); }
.prep-steps li { display: grid; grid-template-columns: minmax(0, 14em) minmax(60px, 1fr) 5em; gap: var(--space-2); align-items: center; }
.prep-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prep-bar { position: relative; height: 6px; background: var(--surface-2, transparent); border-radius: 3px; }
.prep-bar > span { position: absolute; top: 0; bottom: 0; background: var(--text-faint); border-radius: 3px; }
.prep-time { text-align: right; color: var(--text-dim); }
.prep-steps .slow .prep-bar > span { background: var(--warn); }
.prep-steps .failed .prep-bar > span { background: var(--danger); }
/* the model's slip, sent back to it: a quiet note, never red */
.slip { margin: 0; color: var(--text-faint); font-size: var(--text-xs); font-style: italic; }
.tools { display: grid; gap: var(--space-3); margin: 0; padding: var(--space-3) 0 0; list-style: none; }
.text { margin: 0; font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow-y: auto; }
.tool-call { display: grid; justify-items: start; gap: 4px; }
.args { justify-self: stretch; min-width: 0; }
.tool-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; }
.tool-name { color: var(--text-faint); font-size: var(--text-xs); }
.reasoning { margin: 0; color: var(--text-dim); font-size: var(--text-sm); white-space: pre-wrap; }
.pane { padding-top: var(--space-3); }
.answer { display: grid; gap: var(--space-2); padding-top: var(--space-3); }
.dim { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
</style>
