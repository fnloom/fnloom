<script setup lang="ts">
/**
 * claude's config page, drawn with the SDK's config kit: whether Claude Code runs on this machine and who it is signed
 * in as (a check that also lists its models), the folders sessions may start in (each picked with a folder browser
 * that claude answers from this machine), how new sessions start (model, how much they may do without asking), the
 * hub's tools for sessions (a hub MCP picked from the ones the hub lets the Claude system use, each with who it runs as
 * and what it exposes, then checked: the hub mints a session token and the MCP answers with it), and under Advanced how
 * many run at once and when an idle one closes. A first run says where to start. The page saves; this only hands the
 * draft back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import {
  ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigList, ConfigNumber, ConfigPage, ConfigPathPicker, ConfigSection, ConfigStart, ConfigText,
} from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems, type FolderList, type PathCheck } from '@fnloom/sdk/client-ui/state';
import { computed, onMounted, ref, watch } from 'vue';
import type { claude, ClaudeAccountValue, HubMcpChoiceValue } from '../shared/index.ts';
import {
  claudeOutcome, claudeProblems, DEFAULTS, EMPTY_CONFIG, hubMcpOptions, hubMcpOutcome, hubMcpState, MCP_PAGE, MODE_OPTIONS, modelOptions, modeOf, newFolder, NO_HUB_MCP, type ClaudeConfig,
  type ClaudeFolderValue,
} from './config.ts';

const props = defineProps<ConfigViewOf<typeof claude>>();
const { Button, Badge, Banner, Icon } = useConfigParts();

const config = computed((): ClaudeConfig => props.config ?? EMPTY_CONFIG);
function set(patch: Partial<ClaudeConfig>): void {
  props.change({ ...config.value, ...patch });
}

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => claudeProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── Claude Code on this machine ──
const account = ref<ClaudeAccountValue | undefined>();
async function checkClaude(): Promise<CheckOutcome> {
  account.value = await props.system.send.check_claude({}).result;
  return claudeOutcome(account.value);
}

// ── folders, picked on this machine ──
const list = (path: string | null): Promise<FolderList> => props.system.send.browse_folders({ path }).result;
const check = (path: string): Promise<PathCheck> => props.system.send.check_folder({ path }).result;
const folders = computed({ get: () => config.value.folders, set: (next: readonly ClaudeFolderValue[]) => { set({ folders: [...next] }); } });
const first = computed(() => config.value.folders.length === 0);
function addFirst(): void {
  set({ folders: [newFolder()] });
}
const folderName = (folder: ClaudeFolderValue, i: number): string => folder.label ?? (folder.path.split(/[\\/]+/u).filter((part) => part !== '').at(-1) || `folder ${String(i + 1)}`);

// ── new sessions ──
const models = computed(() => modelOptions(account.value?.models ?? [], config.value.model));
const model = computed({
  get: () => config.value.model ?? '',
  set: (value: string) => { const { model: _, ...rest } = config.value; props.change(value.trim() === '' ? rest : { ...rest, model: value.trim() }); },
});
const mode = computed({ get: (): string => config.value.permissionMode ?? DEFAULTS.permissionMode, set: (value: string) => { set({ permissionMode: modeOf(value) }); } });

// ── the hub's tools, through a hub MCP the hub lets the Claude system use ──
const offered = ref<readonly HubMcpChoiceValue[] | undefined>();
const offerProblem = ref('');
async function loadOffered(): Promise<void> {
  offerProblem.value = '';
  try { offered.value = (await props.system.send.hub_mcps({}).result).items; } catch (error) {
    offered.value = [];
    offerProblem.value = `The hub MCPs couldn’t be listed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
onMounted(() => { void loadOffered(); });
const picked = computed(() => config.value.hubMcp?.mcp);
const hubState = computed(() => hubMcpState(offered.value, picked.value));
const hubOptions = computed(() => hubMcpOptions([
  ...(offered.value ?? []),
  // a saved pick the hub no longer offers stays shown, so it can be seen and changed
  ...(hubState.value === 'gone' && picked.value !== undefined ? [{ id: picked.value, name: 'The hub MCP picked before', slug: '', url: '', runsAs: { id: '', name: 'its person' }, exposes: 'The hub no longer offers it.' }] : []),
]));
const hubMcp = computed({
  get: (): string => picked.value ?? NO_HUB_MCP,
  set: (value: string) => { const { hubMcp: _, ...rest } = config.value; props.change(value === NO_HUB_MCP ? rest : { ...rest, hubMcp: { mcp: value } }); },
});
const pickedItem = computed(() => offered.value?.find((item) => item.id === picked.value));
async function testHub(): Promise<CheckOutcome> {
  return hubMcpOutcome(await props.system.send.check_hub_mcp({ mcp: picked.value ?? '' }).result);
}

// ── advanced ──
const advancedOpen = ref((config.value.maxLive ?? DEFAULTS.maxLive) !== DEFAULTS.maxLive || (config.value.idleClose ?? DEFAULTS.idleClose) !== DEFAULTS.idleClose);
</script>

<template>
  <ConfigPage :problems="own" testid="claude-config">
    <ConfigStart
      v-if="first" title="Start here: let Claude Code work on this machine"
      body="Claude Code is a coding agent that works on its own in a folder. Sessions start only in the folders you choose here."
      :steps="['Check that Claude Code runs here and is signed in.', 'Add a folder Claude may work in: Browse to it, or type its full path.', 'Save. You can add more folders any time.']"
    >
      <component :is="Button" variant="primary" icon="plus" data-testid="claude-add-first" @click="addFirst">Add a folder</component>
    </ConfigStart>

    <ConfigSection title="Claude Code on this machine" about="Claude Code runs on the machine this claude is on, signed in with its own account or API key." icon="code" testid="claude-account">
      <ConfigCheck
        :run="checkClaude" label="Check Claude Code" success="Ready" failure="Not ready" about="Starts Claude Code without sending it anything: no model is used."
        testid="claude-check"
      />
    </ConfigSection>

    <ConfigSection title="Folders" about="Where sessions may start: in one of these folders, or a folder under one. Claude’s agents and skills are imported from them too." icon="folder" testid="claude-folders">
      <template #status><component :is="Badge" v-if="!first" tone="neutral">{{ config.folders.length }} {{ config.folders.length === 1 ? 'folder' : 'folders' }}</component></template>
      <ConfigList v-if="!first" v-model:items="folders" :make="newFolder" add-label="Add a folder" :item-name="folderName" testid="claude-folder-list">
        <template #head="{ item, index }"><span class="head">{{ item.path === '' ? 'New folder' : folderName(item, index) }}</span></template>
        <template #item="{ item, index, update }">
          <ConfigPathPicker
            :model-value="item.path" label="Folder" help="Its full path on the machine Claude Code runs on." :problem="at(`folders.${index}.path`)" :wants-write="true"
            :list="list" :check="check" :testid="`claude-folder-path-${index}`" @update:model-value="update({ ...item, path: $event })"
          />
          <ConfigText
            :model-value="item.label ?? ''" label="Label" help="A short name people read for it. Its folder’s name when empty." placeholder="Its folder’s name"
            :problem="at(`folders.${index}.label`)" :testid="`claude-folder-label-${index}`"
            @update:model-value="update($event.trim() === '' ? { path: item.path } : { ...item, label: $event })"
          />
        </template>
      </ConfigList>
      <p v-else-if="problemAt(own, 'folders') !== ''" class="note">No folders yet: add one above.</p>
    </ConfigSection>

    <ConfigSection title="New sessions" about="How a session starts when the request doesn’t say." icon="play" testid="claude-sessions">
      <ConfigChoice
        v-if="account !== undefined && account.models.length > 0" v-model="model" label="Model" help="The model a new session uses." :options="models" look="select"
        testid="claude-model"
      />
      <ConfigText
        v-else v-model="model" label="Model" help="Leave empty for Claude Code’s default, or name one (sonnet, opus). Check Claude Code above to choose from its list."
        placeholder="Claude Code’s default" mono testid="claude-model"
      />
      <ConfigChoice v-model="mode" label="How much it may do without asking" :options="MODE_OPTIONS" look="cards" testid="claude-mode" />
    </ConfigSection>

    <ConfigSection
      title="This hub’s tools for Claude" about="Each tool Claude calls is a hub run, with its approvals. The hub gives every session a token of its own, renewed while it runs."
      icon="link" testid="claude-hub"
    >
      <template #status>
        <component :is="Badge" v-if="pickedItem" tone="ok">{{ pickedItem.name }}</component>
      </template>
      <p v-if="hubState === 'loading'" class="note" data-testid="claude-hub-loading">Asking the hub which hub MCPs Claude may use…</p>
      <template v-else>
        <ConfigChoice
          v-if="hubState !== 'none-available'" v-model="hubMcp" label="Give sessions this hub’s tools" :options="hubOptions" look="cards"
          help="Only the hub MCPs that let the Claude system give its sessions their tools are listed. Only the sessions of the person a hub MCP runs as get it."
          testid="claude-hub-mcp"
        />
        <component :is="Banner" v-if="offerProblem !== ''" tone="danger" data-testid="claude-hub-problem">{{ offerProblem }}</component>
        <component :is="Banner" v-else-if="hubState === 'none-available'" tone="neutral" data-testid="claude-hub-none">
          No hub MCP lets the Claude system give its sessions its tools yet. Make one in Admin › Hub MCP and turn on “Let the Claude system give its sessions these tools”.
        </component>
        <component :is="Banner" v-else-if="hubState === 'gone'" tone="warn" data-testid="claude-hub-gone">
          The hub MCP picked before is gone, turned off, or no longer lets the Claude system use it, so sessions don’t get its tools. Pick another, or None.
        </component>
        <div class="links">
          <a class="go" :href="MCP_PAGE" data-testid="claude-hub-admin"><component :is="Icon" name="external" :size="16" />{{ hubState === 'none-available' ? 'Make one in Admin › Hub MCP' : 'Admin › Hub MCP' }}</a>
        </div>
        <ConfigCheck
          v-if="pickedItem" :run="testHub" label="Check the hub MCP" about="Asks the hub for a session token and connects with it, as a session would." testid="claude-hub-check"
        />
      </template>
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How many sessions run at once, and when an idle one is closed." testid="claude-advanced">
      <ConfigNumber
        :model-value="config.maxLive" label="Sessions running at once" help="The most on this machine; closed sessions don’t count." suffix="sessions" :fallback="8" :min="1" :max="64"
        :problem="at('maxLive')" testid="claude-max-live" @update:model-value="set({ maxLive: $event ?? DEFAULTS.maxLive })"
      />
      <ConfigNumber
        :model-value="config.idleClose" label="Close an idle session after" help="It can be picked up again later, where it left off." kind="duration" :fallback="3600000" :min="60000"
        :problem="at('idleClose')" testid="claude-idle-close" @update:model-value="set({ idleClose: $event ?? DEFAULTS.idleClose })"
      />
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.head { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.links { display: flex; }
.go { display: inline-flex; align-items: center; gap: var(--space-1); width: fit-content; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); font-weight: var(--weight-medium); text-decoration: none; }
.go:hover { border-color: var(--border-strong); }
</style>
