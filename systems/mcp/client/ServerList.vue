<script setup lang="ts">
/**
 * The MCP servers the hub connects to, each an instance of this system: its name, where it is (a URL or a command),
 * how it signs in, its state with its server, what it mirrors (tools, prompts, resources) and how many tools mapped
 * only loosely; each opens its page. "Add MCP server" (`?add=1`) adds one: the hub installs, pairs, configures and
 * starts it. Under the list, the action message switches (`ActionMessagesCard`).
 */
import { InstanceName } from '@fnloom/core';
import { AddServiceDialog, authSummary, ServiceRows, usePageHost, type PathProblems, type ServiceRow } from '@fnloom/sdk/client-ui';
import { computed, onMounted, ref, watch } from 'vue';
import { countsText, mcpServerConfig, mcpServerDraft, readMcpServer, serverLook, serverPath, transportText } from './logic.ts';
import ActionMessagesCard from './ActionMessagesCard.vue';
import McpServerForm from './McpServerForm.vue';
import type { McpServersStore } from './state.ts';

const props = defineProps<{ store: McpServersStore }>();
const host = usePageHost();
const { Frame, Button, Empty, LoadState } = host.components;
const add = host.query.bind('add');
const adding = computed({ get: () => add.value === '1', set: (isOpen) => { host.query.set({ add: isOpen ? '1' : undefined }, { push: true }); } });

const draft = ref(mcpServerDraft());
const instance = ref('');
const problems = ref<PathProblems>({});
const nameError = ref('');
watch(adding, (isOpen) => { if (isOpen) { draft.value = mcpServerDraft(); instance.value = ''; problems.value = {}; nameError.value = ''; } });

/** Each server as its row shows it. */
const rows = computed(() => (props.store.list.value.value ?? []).map((view): ServiceRow => {
  const config = readMcpServer(view.config?.value);
  const read = props.store.statuses.value.get(view.instance);
  const status = read !== undefined && 'status' in read ? read.status : undefined;
  const loose = status?.degraded.length ?? 0;
  return {
    key: view.instance, to: { path: serverPath(view.instance) }, label: config?.label ?? view.instance, look: serverLook(view.status, read),
    where: config === undefined ? 'Not set up' : transportText(config),
    detail: [view.instance, config === undefined ? '' : authSummary(config.auth)].filter((part) => part !== '').join(' · '),
    warning: loose === 0 ? undefined : `${loose} loose`, figures: status === undefined ? undefined : countsText(status),
  };
}));

onMounted(() => { void props.store.load(props.store.list.value.value !== undefined); });

async function save(): Promise<void> {
  const checked = mcpServerConfig(draft.value);
  const name = InstanceName.safeParse(instance.value);
  problems.value = checked.ok ? {} : checked.problems;
  nameError.value = name.success ? '' : 'invalid';
  if (!checked.ok || !name.success) { return; }
  const description = draft.value.description.trim();
  const added = await props.store.add(name.data, checked.config, description === '' ? undefined : description);
  if (!added.ok) { return; }
  host.notify.ok(`Added ${draft.value.label.trim()}`, 'It connects in a moment.');
  host.go({ path: serverPath(added.value.instance), query: {} }, { replace: true });
}
</script>

<template>
  <component :is="Frame" title="MCP servers" description="MCP servers the hub connects to: their tools become fns, their prompts /commands, their resources browsable.">
    <template #actions>
      <component :is="Button" variant="primary" icon="plus" data-testid="add-mcp-server" @click="adding = true">Add MCP server</component>
    </template>
    <component :is="LoadState" :loading="store.list.loading.value" :problem="store.list.problem.value" :ready="store.list.value.value !== undefined" :empty="rows.length === 0" @retry="store.load()">
      <template #empty>
        <component :is="Empty" icon="braces" title="No MCP servers yet" body="Add one by its URL or the command that starts it; its tools join the chat with approvals and visibility like any fn.">
          <template #actions><component :is="Button" variant="primary" icon="plus" @click="adding = true">Add MCP server</component></template>
        </component>
      </template>
      <ServiceRows :rows="rows" icon="braces" testid="mcp-servers" />
    </component>
    <ActionMessagesCard :store="store" />
    <AddServiceDialog
      v-model:open="adding" v-model:instance="instance" title="Add MCP server" description="The hub connects to it and mirrors its tools, prompts and resources."
      :label="draft.label" name-hint="Its fns are named after it (linear_create_issue); it can't change later." :name-error="nameError"
      :busy="store.adding.busy.value" :problem="store.adding.problem.value" @save="save"
    >
      <McpServerForm v-model="draft" :problems="problems" />
    </AddServiceDialog>
  </component>
</template>
