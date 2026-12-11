<script setup lang="ts">
/**
 * claude's config page, drawn with the SDK's config kit: whether Claude Code runs on this machine and who it is signed
 * in as (a check that also lists its models), the folders sessions may start in (each picked with a folder browser
 * that claude answers from this machine), how new sessions start (model, how much they may do without asking), the
 * hub's tools for one person's sessions (a hub MCP, tested), and under Advanced how many run at once and when an idle
 * one closes. A first run says where to start. The page saves; this only hands the draft back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import {
  ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigList, ConfigNumber, ConfigPage, ConfigPathPicker, ConfigPeople, ConfigSecret, ConfigSection, ConfigStart, ConfigText, ConfigToggle,
} from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems, type FolderList, type PathCheck } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import type { claude, ClaudeAccountValue } from '../shared/index.ts';
import { claudeOutcome, claudeProblems, DEFAULTS, EMPTY_CONFIG, hubMcpOutcome, MODE_OPTIONS, modelOptions, modeOf, newFolder, type ClaudeConfig, type ClaudeFolderValue } from './config.ts';

const props = defineProps<ConfigViewOf<typeof claude>>();
const { Button, Badge, Banner } = useConfigParts();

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

// ── the hub's tools, through a hub MCP ──
const hubOn = computed({
  get: () => config.value.hubMcp !== undefined,
  set: (on: boolean) => { const { hubMcp: _, ...rest } = config.value; props.change(on ? { ...rest, hubMcp: { url: '', secret: '' } } : rest); },
});
function hubMcp(patch: Partial<NonNullable<ClaudeConfig['hubMcp']>>): void {
  const next = { url: '', secret: '', ...config.value.hubMcp, ...patch };
  if (next.person === undefined || next.person.trim() === '') { const { person: _, ...rest } = next; set({ hubMcp: rest }); return; }
  set({ hubMcp: next });
}
const mcp = computed(() => config.value.hubMcp ?? { url: '', secret: '' });
async function testHub(): Promise<CheckOutcome> {
  return hubMcpOutcome(await props.system.send.check_hub_mcp({ url: mcp.value.url, secret: mcp.value.secret }).result);
}
const hubWait = computed(() => (config.value.hubMcp?.url.trim() === '' ? 'Paste its address first.' : config.value.hubMcp?.secret === '' ? 'Paste its secret first.' : ''));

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

    <ConfigSection title="This hub’s tools for Claude" about="Let one person’s sessions use this hub’s fns, through a hub MCP made for them. Each tool Claude calls is a hub run, with its approvals." icon="link" testid="claude-hub">
      <ConfigToggle v-model="hubOn" label="Give Claude this hub’s tools" help="Off: sessions have only Claude Code’s own tools." testid="claude-hub-on" />
      <template v-if="hubOn">
        <ConfigText
          :model-value="mcp.url" label="Hub MCP address" help="Shown on Admin › MCP when the hub MCP is made." type="url" placeholder="https://hub.example.com/mcp/…"
          :problem="at('hubMcp.url')" mono required testid="claude-hub-url" @update:model-value="hubMcp({ url: $event })"
        />
        <ConfigSecret
          :model-value="mcp.secret" label="Hub MCP secret" help="Shown once, when the hub MCP is made." :problem="at('hubMcp.secret')" required
          testid="claude-hub-secret" @update:model-value="hubMcp({ secret: $event ?? '' })"
        />
        <ConfigPeople
          :model-value="mcp.person === undefined || mcp.person === '' ? [] : [mcp.person]" label="Made for" :kinds="['person']" :max="1"
          help="The person the hub MCP was made for: only their sessions get these tools, since every call runs as them."
          :problem="at('hubMcp.person')" testid="claude-hub-person" @update:model-value="hubMcp({ person: $event[0] ?? '' })"
        />
        <component :is="Banner" v-if="(mcp.person ?? '') === ''" tone="warn" data-testid="claude-hub-nobody">Without a person, no session gets these tools.</component>
        <ConfigCheck :run="testHub" label="Test the hub MCP" :disabled="hubWait !== ''" :wait-for="hubWait" testid="claude-hub-check" />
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
</style>
