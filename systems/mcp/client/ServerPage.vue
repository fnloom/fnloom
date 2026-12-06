<script setup lang="ts">
/**
 * One MCP server (`servers/<instance>/<tab>`), its tab in the URL: the overview (its state with its server and why,
 * what the server said about itself, where it is and how it signs in, what it mirrors, with links to its resources,
 * its instance and its sign-ins page when people sign in to it), its tools (the fns it mirrors, the loosely mapped ones
 * marked), its prompts (context items with `/commands`), its actions' status messages (Messages) and its settings (saved as the instance's config; kept secrets
 * stay unless replaced). Removing it removes the instance.
 */
import type { InstanceName } from '@fnloom/core';
import { connectFlowOf, type AppPlace, type FactItem, type TabChoice } from '@fnloom/sdk';
import { authSummary, plainClick, useAppParts, usePageHost, useParts, type PathProblems } from '@fnloom/sdk/client-ui';
import { computed, ref, watch } from 'vue';
import { mcpRootOf } from '../shared/servers.ts';
import {
  APPROVAL_WORDS, commandText, countsText, isDegraded, MCP, mcpServerConfig, mcpServerDraft, readMcpServer, serverLook, serverPath, ServerTab, TRANSPORT_WORDS, transportText,
} from './logic.ts';
import ActionMessagesTab from './ActionMessagesTab.vue';
import McpServerForm from './McpServerForm.vue';
import type { McpServersStore } from './state.ts';

const props = defineProps<{ store: McpServersStore; instance: InstanceName; tab: ServerTab }>();
const host = usePageHost();
const app = useAppParts();
const { Frame, Button, Banner, Card, Icon, Tabs, LoadState, Badge, Facts, FnList, Confirm } = useParts();

const view = computed(() => props.store.find(props.instance));
const config = computed(() => readMcpServer(view.value?.config?.value));
const read = computed(() => props.store.statuses.value.get(props.instance));
const status = computed(() => (read.value !== undefined && 'status' in read.value ? read.value.status : undefined));
const look = computed(() => (view.value === undefined ? undefined : serverLook(view.value.status, read.value)));
const title = computed(() => config.value?.label ?? props.instance);
const tools = computed(() => props.store.tools.value.value ?? []);
const prompts = computed(() => props.store.prompts.value.value ?? []);
const degraded = computed(() => tools.value.filter((fn) => isDegraded(status.value, props.instance, fn.name)));
const signIn = computed(() => (config.value === undefined || config.value.transport.type === 'stdio' ? undefined : connectFlowOf(config.value.auth)));

const tabs = computed<readonly TabChoice[]>(() => [
  { value: 'overview', label: 'Overview' },
  { value: 'tools', label: 'Tools', count: tools.value.length },
  { value: 'prompts', label: 'Prompts', count: prompts.value.length },
  { value: 'messages', label: 'Messages' },
  { value: 'settings', label: 'Settings' },
]);
const tab = computed({
  get: (): string => props.tab,
  set: (next: string) => { const read = ServerTab.safeParse(next); if (read.success) { host.go({ path: serverPath(props.instance, read.data) }); } },
});

const facts = computed<readonly FactItem[]>(() => {
  const c = config.value;
  const s = status.value;
  const list: FactItem[] = [];
  if (s?.server !== undefined) { list.push({ label: 'Server', value: `${s.server.name} ${s.server.version}`, title: `Protocol ${s.server.protocol}` }); }
  if (c !== undefined) {
    list.push({ label: TRANSPORT_WORDS[c.transport.type].label, value: transportText(c), code: true });
    if (c.transport.type !== 'stdio') { list.push({ label: 'Sign-in', value: authSummary(c.auth) }); }
    list.push({ label: 'Approval', value: `${APPROVAL_WORDS[c.approval].label}${c.trusted ? ', read-only marks trusted' : ''}` });
  }
  if (s !== undefined) {
    list.push({ label: 'Mirrors', value: countsText(s) });
    list.push({ label: 'Checked', value: host.format.relativeTime(s.checkedAt, Date.now()), title: host.format.fullTime(s.checkedAt) });
  }
  list.push({ label: 'Instance', value: props.instance, code: true });
  return list;
});

// the settings tab's draft: the saved config until changed
const draft = ref(mcpServerDraft());
const problems = ref<PathProblems>({});
const hubProblems = ref<readonly string[]>([]);
const removing = ref(false);
watch(() => view.value?.config?.version, () => { draft.value = mcpServerDraft(view.value?.config?.value); problems.value = {}; }, { immediate: true });
void props.store.show(props.instance);

const open = (event: MouseEvent, to: AppPlace): void => { if (plainClick(event)) { app.go(to); } };
const back = (event: MouseEvent): void => { if (plainClick(event)) { host.go({ path: [] }); } };

async function save(): Promise<void> {
  const checked = mcpServerConfig(draft.value);
  problems.value = checked.ok ? {} : checked.problems;
  if (!checked.ok) { return; }
  const result = await props.store.configure(props.instance, checked.config);
  hubProblems.value = result.ok ? [] : result.problems;
  if (!result.ok) { return; }
  host.notify.ok('Settings saved', 'It reconnects with them.');
  void props.store.readStatus(props.instance);
}

async function remove(): Promise<void> {
  const ok = await props.store.remove(props.instance);
  removing.value = false;
  if (!ok) { host.notify.error(props.store.removing.problem.value || `Couldn't remove ${title.value}.`); return; }
  host.notify.ok(`Removed ${title.value}`, 'Its fns, prompts and resources are gone.');
  host.go({ path: [] });
}
</script>

<template>
  <component :is="Frame" :title="title" :description="config?.description ?? ''" keep-title>
    <template #crumb>
      <a :href="host.href({ path: [] })" class="crumb" data-testid="back-to-servers" @click="back"><component :is="Icon" name="chevron-left" :size="14" />MCP servers</a>
    </template>
    <template #actions>
      <component :is="Button" icon="refresh" variant="ghost" data-testid="server-refresh" @click="store.readStatus(instance)">Check</component>
      <component :is="Button" icon="trash" variant="ghost" data-testid="server-remove" @click="removing = true">Remove</component>
    </template>
    <component
      :is="LoadState" :loading="store.list.loading.value" :problem="store.list.problem.value" :ready="store.list.value.value !== undefined" :empty="view === undefined"
      empty-icon="braces" empty-title="No such MCP server" empty-body="It may have been removed." :lines="8" @retry="store.show(instance)"
    >
      <template v-if="view">
        <div class="status-row">
          <component :is="Badge" v-if="look" :tone="look.tone" dot :live="look.live" data-testid="status">{{ look.word }}</component>
        </div>
        <component :is="Tabs" v-model="tab" :tabs="tabs" label="MCP server" />

        <template v-if="tab === 'overview'">
          <component :is="Banner" v-if="status?.state === 'needs-auth'" tone="warn" data-testid="server-needs-auth">
            It needs a sign-in before its tools can be used.
            <template #actions><component :is="Button" size="sm" @click="app.go({ connect: MCP })">Sign in</component></template>
          </component>
          <component :is="Banner" v-else-if="status?.problem" tone="danger" data-testid="server-problem">{{ status.problem }}</component>
          <component :is="Banner" v-else-if="read && 'problem' in read" tone="warn" data-testid="server-status-problem">{{ read.problem }}</component>
          <component :is="Card" compact>
            <component :is="Facts" :facts="facts" testid="server-facts" />
            <p v-if="status?.server?.instructions" class="instructions">{{ status.server.instructions }}</p>
          </component>
          <div class="links">
            <a v-if="(status?.resources ?? 0) > 0" :href="app.href({ resources: { under: mcpRootOf(instance) } })" @click="open($event, { resources: { under: mcpRootOf(instance) } })"><component :is="Icon" name="layers" :size="14" />Its resources</a>
            <a v-if="signIn !== undefined" :href="app.href({ connect: MCP })" data-testid="server-connections" @click="open($event, { connect: MCP })"><component :is="Icon" name="key" :size="14" />Sign-ins</a>
            <a :href="app.href({ instance: { system: MCP, instance } })" @click="open($event, { instance: { system: MCP, instance } })"><component :is="Icon" name="server" :size="14" />Its instance</a>
          </div>
          <p v-if="(status?.leftOut ?? 0) > 0" class="dim">{{ status?.leftOut }} tools were left out past the most tools setting.</p>
        </template>

        <template v-else-if="tab === 'tools'">
          <component :is="Banner" v-if="degraded.length > 0" tone="warn" data-testid="server-degraded">
            {{ degraded.length === 1 ? 'One tool takes' : `${degraded.length} tools take` }} any JSON: the server's schema did not map cleanly, so the server checks the args.
          </component>
          <component :is="LoadState" :loading="store.tools.loading.value" :problem="store.tools.problem.value" :ready="store.tools.value.value !== undefined" :empty="tools.length === 0" empty-icon="fn" empty-title="No tools" empty-body="It has not listed any tools yet." @retry="store.show(instance)">
            <component :is="FnList" :fns="tools" />
          </component>
        </template>

        <template v-else-if="tab === 'prompts'">
          <component :is="LoadState" :loading="store.prompts.loading.value" :problem="store.prompts.problem.value" :ready="store.prompts.value.value !== undefined" :empty="prompts.length === 0" empty-icon="book" empty-title="No prompts" :empty-body="config?.prompts === false ? 'Mirroring prompts is off in its settings.' : 'It has no prompts.'" @retry="store.show(instance)">
            <ul class="list" data-testid="server-prompts">
              <li v-for="item in prompts" :key="item.name">
                <a class="row" :href="app.href({ context: item.name })" @click="open($event, { context: item.name })">
                  <code class="command">{{ commandText(item) ?? item.name }}</code>
                  <span class="about">{{ item.decl.title ?? item.decl.description }}</span>
                </a>
              </li>
            </ul>
          </component>
        </template>

        <ActionMessagesTab v-else-if="tab === 'messages'" :store="store" />

        <form v-else class="settings" novalidate data-testid="server-settings" @submit.prevent="save">
          <component :is="Card" compact>
            <McpServerForm v-model="draft" :problems="problems" />
          </component>
          <component :is="Banner" v-for="problem in hubProblems" :key="problem" tone="danger">{{ problem }}</component>
          <div class="save">
            <component :is="Button" variant="ghost" @click="draft = mcpServerDraft(view.config?.value)">Revert</component>
            <component :is="Button" type="submit" variant="primary" :loading="store.saving.busy.value" data-testid="server-save">Save</component>
          </div>
        </form>
      </template>
    </component>
    <component
      :is="Confirm" v-model:open="removing" :title="`Remove ${title}?`" body="Its fns, prompts and resources leave the hub, and its settings and connections are deleted."
      confirm="Remove" :busy="store.removing.busy.value" @confirm="remove"
    />
  </component>
</template>

<style scoped>
.crumb { display: inline-flex; align-items: center; gap: 2px; margin-left: -2px; color: var(--text-dim); font-weight: var(--weight-medium); text-decoration: none; }
.crumb:hover { color: var(--accent); }
.status-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.instructions { margin: var(--space-3) 0 0; padding-top: var(--space-3); border-top: 1px solid var(--border); color: var(--text-dim); font-size: var(--text-sm); white-space: pre-wrap; }
.links { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); font-size: var(--text-sm); }
.links a { display: inline-flex; align-items: center; gap: var(--space-1); }
.list { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
.list > li + li { border-top: 1px solid var(--border); }
.row { display: grid; grid-template-columns: minmax(8rem, max-content) minmax(0, 1fr); gap: var(--space-3); align-items: baseline; padding: var(--space-2) var(--space-4); color: var(--text); text-decoration: none; }
.row:hover { background: var(--surface-2); text-decoration: none; }
.command { overflow-wrap: anywhere; }
.about { color: var(--text-dim); font-size: var(--text-sm); }
.settings { display: grid; gap: var(--space-4); max-width: 48rem; }
.save { display: flex; justify-content: flex-end; gap: var(--space-2); }
@media (max-width: 479.98px) {
  .row { grid-template-columns: minmax(0, 1fr); }
}
</style>
