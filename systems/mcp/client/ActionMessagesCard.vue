<script setup lang="ts">
/**
 * The action message switches, on the MCP servers list: whether a model writes each MCP action's status messages once
 * (templates, kept per action and version) and whether it writes each call's own messages live, how much of a result
 * the live result message reads, and how long a live message may take. The model is the Action messages role's
 * (Models page). Saved as the hub option `actionMessages`.
 */
import { useParts, usePageHost } from '@fnloom/sdk/client-ui';
import { onMounted, ref, watch } from 'vue';
import { messagesDraft, readMessagesDraft, type MessagesDraft } from './messages.ts';
import type { McpServersStore } from './state.ts';

const props = defineProps<{ store: McpServersStore }>();
const host = usePageHost();
const { Card, Switch, Input, Button, Banner } = useParts();

const draft = ref<MessagesDraft>(messagesDraft());
const problems = ref({ resultChars: '', liveSeconds: '' });
watch(() => props.store.messages.value.value, (view) => { draft.value = messagesDraft(view?.value); problems.value = { resultChars: '', liveSeconds: '' }; }, { immediate: true });
onMounted(() => { void props.store.loadMessages(props.store.messages.value.value !== undefined); });

async function save(): Promise<void> {
  const read = readMessagesDraft(draft.value);
  if (!read.ok) { problems.value = read.problems; return; }
  if (await props.store.saveMessages(read.value)) { host.notify.ok('Action messages saved'); }
}
</script>

<template>
  <component :is="Card" compact data-testid="action-messages">
    <form class="messages" novalidate @submit.prevent="save">
      <div class="head">
        <h2>Action messages</h2>
        <p>MCP actions show generic messages while they run ("Calling …"). A model can write clearer ones. It is the Action messages model on the Models page (the Context metadata model when that is not set).</p>
      </div>
      <component :is="Banner" v-if="store.messages.problem.value" tone="warn">{{ store.messages.problem.value }}</component>
      <div class="switches">
        <component
          :is="Switch" v-model="draft.templates" label="Written once per action" data-testid="action-messages-templates"
          description="On an action's first call the model writes its messages for every state (running, trying again, done, failed, several at once). They are kept and used for every call after, and written again when the action changes."
        />
        <component
          :is="Switch" v-model="draft.live" label="Written live for each call" data-testid="action-messages-live"
          description="For each call the model writes a short message from what the call was given, then one from its result. The call never waits: the usual message shows first and is replaced when the new one comes. Each call's cost goes to the person who made it."
        />
      </div>
      <div class="pair">
        <component :is="Input" v-model="draft.resultChars" label="Result characters read" type="number" hint="Plain text keeps its last characters; JSON is shortened to about this size." :error="problems.resultChars" data-testid="action-messages-chars" />
        <component :is="Input" v-model="draft.liveSeconds" label="Live message timeout (seconds)" type="number" hint="A live message that takes longer is given up on." :error="problems.liveSeconds" />
      </div>
      <component :is="Banner" v-if="store.savingMessages.problem.value" tone="danger">{{ store.savingMessages.problem.value }}</component>
      <div class="save">
        <component :is="Button" type="submit" variant="primary" :loading="store.savingMessages.busy.value" data-testid="action-messages-save">Save</component>
      </div>
    </form>
  </component>
</template>

<style scoped>
.messages { display: grid; gap: var(--space-4); min-width: 0; }
.head h2 { margin: 0; font-size: var(--text-base); font-weight: var(--weight-semibold); }
.head p { margin: var(--space-1) 0 0; color: var(--text-dim); font-size: var(--text-sm); }
.switches { display: grid; gap: var(--space-3); }
.pair { display: grid; gap: var(--space-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }
.save { display: flex; justify-content: flex-end; }
</style>
