<script setup lang="ts">
/**
 * A conversation with a model, message by message, as the model saw it: each message's role, the hub's tagged
 * additions picked out (`<local-time>…`), its text, and the tool calls it made. A tool that is a fn (`hub__fns_search`
 * read back to `hub/fns_search`, or the fn a static `run` call names) is a `FnPill` that opens the fn modal; a call the
 * model got wrong carries a calm note that it went back to the model (`offered` lists the tools it had, for that
 * note). Shared by an LLM call's details ("What it saw") and a run's transcript, whose `call` slot adds each fn call's
 * outcome under it (its result, approval and cost). `hideSystem` leaves the system prompt out (the transcript shows it
 * on its own, folded).
 */
import { fnOfStoredToolName, type LlmMessage, type LlmToolCall, type QualifiedName } from '@fnloom/core';
import { computed, watchEffect } from 'vue';
import { useStoresIfAny } from '../../state/stores.ts';
import FnPill from '../../fns/components/FnPill.vue';
import { UiDataView } from '../../ui/index.ts';
import { messageContent, taggedBlocks, toolCallFn as callFn, toolCallSlip } from '../logic/inspect.ts';

const props = withDefaults(defineProps<{
  messages: readonly LlmMessage[];
  /** The tools the call offered, so a call to another is noted as the model's slip. */
  offered?: readonly string[] | undefined;
  hideSystem?: boolean;
  /** Plain-words role names ("You", "Model") instead of the raw roles. */
  roleLabels?: Readonly<Partial<Record<LlmMessage['role'], string>>>;
}>(), { offered: undefined, hideSystem: false, roleLabels: () => ({}) });
defineSlots<{ call?: (props: { tool: LlmToolCall }) => unknown }>();

// a tool's name read back to its fn; a cut name is asked of the hub once
const stores = useStoresIfAny();
watchEffect(() => { void stores?.modelNames.resolve(props.messages.flatMap((m) => (m.toolCalls ?? []).map((tool) => tool.name))); });
const cut = (name: string): QualifiedName | undefined => stores?.modelNames.known.value.get(name);
const fnOfToolName = (name: string): QualifiedName | undefined => fnOfStoredToolName(name, cut);
const toolCallFn = (tool: Pick<LlmToolCall, 'name' | 'arguments'>): QualifiedName | undefined => callFn(tool, cut);

const shown = computed(() => props.messages.flatMap((m, i) => {
  if (props.hideSystem && m.role === 'system') { return []; }
  const text = messageContent(m);
  return [{ key: i, role: m.role, label: props.roleLabels[m.role] ?? m.role, text, tags: taggedBlocks(text), toolCalls: m.toolCalls ?? [] }];
}));
</script>

<template>
  <ol class="messages" data-testid="llm-messages">
    <li v-for="m in shown" :key="m.key" class="message" :class="m.role" :data-role="m.role" data-testid="llm-message">
      <span class="role">{{ m.label }}</span>
      <div v-if="m.tags.length > 0" class="tags">
        <div v-for="(tag, i) in m.tags" :key="i" class="tag"><span class="tag-name">&lt;{{ tag.tag }}&gt;</span> {{ tag.text }}</div>
      </div>
      <pre v-if="m.text !== ''" class="text">{{ m.text }}</pre>
      <div v-for="tool in m.toolCalls" :key="tool.id" class="tool-call" data-testid="llm-tool-call">
        <code v-if="fnOfToolName(tool.name) === undefined" class="tool-name">{{ tool.name }}</code><FnPill v-if="toolCallFn(tool)" :name="toolCallFn(tool) ?? ''" />
        <p v-if="toolCallSlip(tool, offered) !== ''" class="slip" data-testid="llm-tool-slip">{{ toolCallSlip(tool, offered) }}</p>
        <UiDataView class="args" :text="tool.arguments" label="Args" compact :max-height="240" place="llm-tool-args" />
        <slot name="call" :tool="tool" />
      </div>
    </li>
  </ol>
</template>

<style scoped>
.messages { display: grid; gap: var(--space-3); margin: 0; padding: var(--space-3) 0 0; list-style: none; }
.message { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border-left: 3px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface-2); min-width: 0; }
.message.system { border-left-color: var(--accent); }
.message.user { border-left-color: var(--ok); }
.message.tool { border-left-color: var(--warn); }
.role { color: var(--text-faint); font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.04em; }
.tags { display: grid; gap: 2px; }
.tag { font-size: var(--text-xs); color: var(--text-dim); overflow-wrap: anywhere; }
.tag-name { font-family: var(--mono); color: var(--accent); }
.text { margin: 0; font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow-y: auto; }
.tool-call { display: grid; justify-items: start; gap: 4px; min-width: 0; }
.args { justify-self: stretch; min-width: 0; }
.tool-name { color: var(--text-faint); font-size: var(--text-xs); }
/* the model's slip, sent back to it: a quiet note, never red */
.slip { margin: 0; color: var(--text-faint); font-size: var(--text-xs); font-style: italic; }
</style>
