<script setup lang="ts">
/**
 * fs's config page, drawn with the SDK's config kit: the folders it works in (each picked with a folder browser that
 * fs answers from this machine, checked as it is typed, never a relative path), what it treats as sensitive, what
 * commands get, its machine metrics, and under Advanced how long commands may run, its undo copies and its own source
 * folder. A first run says where to start. The page saves; this only hands the draft back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import {
  ConfigAdvanced, ConfigChoice, ConfigField, ConfigList, ConfigNumber, ConfigPage, ConfigPathPicker, ConfigSection, ConfigStart, ConfigText, ConfigToggle,
} from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type ConfigProblems, type ConfigUnit, type FolderList, type PathCheck } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { DEFAULT_RULES_WORDS, EMPTY_CONFIG, fsProblems, INDEX_OPTIONS, newRoot, sensitiveChoice, withPath, type FsConfig, type FsRoot, type SensitiveChoice } from './config.ts';
import type { fs } from '../shared/index.ts';

const props = defineProps<ConfigViewOf<typeof fs>>();
const { Button, ChipInput, Badge, Banner } = useConfigParts();

const config = computed((): FsConfig => props.config ?? EMPTY_CONFIG);
function set(patch: Partial<FsConfig>): void {
  props.change({ ...config.value, ...patch });
}

// ── problems: ours in words; a field shows the config type's where we say nothing (the footer adds those itself) ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => fsProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the folder picker, answered by fs on this machine ──
const list = (path: string | null): Promise<FolderList> => props.system.send.folders({ path }).result;
const check = (path: string): Promise<PathCheck> => props.system.send.check_folder({ path }).result;

// ── folders ──
const roots = computed({ get: () => config.value.roots, set: (next: readonly FsRoot[]) => { set({ roots: [...next] }); } });
const first = computed(() => config.value.roots.length === 0);
function addFirst(): void {
  set({ roots: [newRoot()] });
}

// ── sensitive files ──
const sensitive = computed({
  get: (): SensitiveChoice => sensitiveChoice(config.value),
  set: (next: string) => {
    if (next === 'defaults') { const { sensitive: _, ...rest } = config.value; props.change(rest); }
    if (next === 'trust') { set({ sensitive: [] }); }
  },
});
const sensitiveOptions = computed(() => [
  { value: 'defaults', label: 'The safe defaults', about: 'fs asks before reading or changing the files below, and never shows them in listings or search.' },
  { value: 'trust', label: 'Trust every file', about: 'Nothing is treated as sensitive; only changes inside .git still ask. For a folder with nothing private in it.' },
  ...(sensitive.value === 'custom' ? [{ value: 'custom', label: `Its own rules (${String(config.value.sensitive?.length ?? 0)})`, about: 'The rules this fs was given; choose another option to replace them.' }] : []),
]);

// ── commands ──
const commandEnv = computed({ get: () => config.value.commandEnv ?? [], set: (names: readonly string[]) => { set({ commandEnv: names.length === 0 ? undefined : [...names] }); } });
const readName = (text: string): string | undefined => (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(text.trim()) ? text.trim() : undefined);
function commands(patch: Partial<NonNullable<FsConfig['commands']>>): void {
  const next = { ...config.value.commands, ...patch };
  set({ commands: next.timeout === undefined && next.maxTimeout === undefined ? undefined : next });
}

// ── metrics ──
const recording = computed({ get: () => config.value.metrics?.record === true, set: (on: boolean) => { set({ metrics: { ...config.value.metrics, record: on } }); } });
const syncEvery = computed({ get: () => config.value.metrics?.syncEvery, set: (ms: number | undefined) => { set({ metrics: { ...config.value.metrics, syncEvery: ms } }); } });

// ── advanced ──
const MB_UNITS: readonly ConfigUnit[] = [{ value: 'MB', label: 'MB', factor: 1 }, { value: 'GB', label: 'GB', factor: 1024 }];
function snapshots(patch: Partial<NonNullable<FsConfig['snapshots']>>): void {
  const next = { perFile: config.value.snapshots?.perFile ?? 20, totalMb: config.value.snapshots?.totalMb ?? 500, ...patch };
  set({ snapshots: next });
}
const self = computed({ get: () => config.value.self ?? '', set: (path: string) => { set({ self: path.trim() === '' ? undefined : path }); } });
const advancedOpen = ref(config.value.commands !== undefined || config.value.snapshots !== undefined || config.value.self !== undefined);
</script>

<template>
  <ConfigPage :problems="own" testid="fs-config">
    <ConfigStart
      v-if="first" title="Start here: pick a folder fnloom can work in"
      body="fs reads and changes files only inside the folders you choose here. Nothing outside them can be reached, by an agent or a command."
      :steps="['Add a folder, then Browse to it on this machine (or type its full path).', 'Say whether fnloom may change files in it, or only read them.', 'Save. You can add more folders any time.']"
    >
      <component :is="Button" variant="primary" icon="plus" data-testid="fs-add-first" @click="addFirst">Add a folder</component>
    </ConfigStart>

    <ConfigSection title="Folders" about="The folders fnloom works in. Paths start with a folder's name when there are several (notes/todo.md)." icon="folder" testid="fs-roots">
      <template #status><component :is="Badge" v-if="!first" tone="neutral">{{ config.roots.length }} {{ config.roots.length === 1 ? 'folder' : 'folders' }}</component></template>
      <div v-if="!first || problemAt(own, 'roots') === ''">
        <ConfigList v-model:items="roots" :make="newRoot" add-label="Add a folder" :item-name="(root: FsRoot, i: number) => root.name || `folder ${i + 1}`" testid="fs-root-list">
          <template #head="{ item }">
            <span class="head">
              {{ item.name || 'New folder' }}
              <component :is="Badge" :tone="item.writable ? 'accent' : 'neutral'">{{ item.writable ? 'Can change files' : 'Read only' }}</component>
            </span>
          </template>
          <template #item="{ item, index, update }">
            <ConfigPathPicker
              :model-value="item.path" label="Folder" help="Its full path on the machine fs runs on." :problem="at(`roots.${index}.path`)" :wants-write="item.writable"
              :list="list" :check="check" :testid="`fs-root-path-${index}`" @update:model-value="update(withPath(item, $event))"
            />
            <ConfigText
              :model-value="item.name" label="Name" help="Short, with no slashes: paths in this folder start with it." :problem="at(`roots.${index}.name`)" mono
              :testid="`fs-root-name-${index}`" @update:model-value="update({ ...item, name: $event })"
            />
            <ConfigToggle
              :model-value="item.writable" label="Can change files" :testid="`fs-root-writable-${index}`"
              :help="item.writable ? 'fnloom may write, edit and delete files here (each change can be undone, and may ask first).' : 'Read only: fnloom can read and search here, but never change anything.'"
              @update:model-value="update({ ...item, writable: $event })"
            />
            <ConfigChoice
              :model-value="item.index" label="Search index" help="What search can find in this folder by meaning." :options="INDEX_OPTIONS" look="select"
              :testid="`fs-root-index-${index}`" @update:model-value="update({ ...item, index: $event === 'all' || $event === 'none' ? $event : 'on-read' })"
            />
          </template>
        </ConfigList>
      </div>
      <p v-if="problemAt(own, 'roots') !== '' && !first" class="problem" role="alert">{{ problemAt(own, 'roots') }}</p>
    </ConfigSection>

    <ConfigSection title="Sensitive files" about="Files fnloom treats with care: it asks the person before reading or changing them." icon="shield" testid="fs-sensitive">
      <ConfigChoice v-model="sensitive" label="Which files are sensitive" :options="sensitiveOptions" look="cards" testid="fs-sensitive-choice" />
      <div v-if="sensitive === 'defaults'" class="rules" data-testid="fs-sensitive-rules">
        <span class="lead">Treated as sensitive:</span>
        <ul><li v-for="line in DEFAULT_RULES_WORDS" :key="line">{{ line }}</li></ul>
      </div>
      <div v-else-if="sensitive === 'custom'" class="rules" data-testid="fs-sensitive-rules">
        <ul><li v-for="rule in config.sensitive ?? []" :key="rule.name"><strong>{{ rule.name }}</strong>: {{ rule.why }} (read: {{ rule.read }}, change: {{ rule.write }})</li></ul>
      </div>
      <component :is="Banner" v-else tone="warn">Every file can be read and shown, keys and passwords included. Only use this for folders with nothing private in them.</component>
    </ConfigSection>

    <ConfigSection title="Commands" about="How fnloom runs commands (builds, tests, git) in these folders." icon="code" testid="fs-commands">
      <ConfigField label="Env variables for commands" help="Passed on to commands by name (PATH, home and locale always are). fs's own keys never are." testid="fs-command-env">
        <component :is="ChipInput" v-model="commandEnv" label="Variable names" hint="Enter adds one." placeholder="JAVA_HOME" :read="readName" refusal="Letters, digits and _ only." />
      </ConfigField>
      <p class="note">Which commands run without asking is each person’s <strong>Shell</strong> setting (Admin › Settings).</p>
    </ConfigSection>

    <ConfigSection title="Machine metrics" about="CPU, memory, drives, network, disk and GPU over time, for the Machines page." icon="monitor" testid="fs-metrics">
      <ConfigToggle v-model="recording" label="Record this machine's metrics" help="Off: the Machines page shows only what is happening now." testid="fs-metrics-record" />
      <ConfigNumber v-if="recording" v-model="syncEvery" label="Save samples every" kind="duration" :fallback="60000" :min="5000" testid="fs-metrics-sync" />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How long commands may run, how many undo copies to keep, and fs's own source folder." testid="fs-advanced">
      <ConfigNumber
        :model-value="config.commands?.timeout" label="A command may run for" help="When the command asks for no time of its own." kind="duration" :fallback="120000" :min="1000"
        :problem="at('commands.timeout')" testid="fs-command-timeout" @update:model-value="commands({ timeout: $event })"
      />
      <ConfigNumber
        :model-value="config.commands?.maxTimeout" label="Longest a command may run" help="The most a command may ask for." kind="duration" :fallback="600000" :min="1000"
        :problem="at('commands.maxTimeout')" testid="fs-command-max" @update:model-value="commands({ maxTimeout: $event })"
      />
      <ConfigNumber
        :model-value="config.snapshots?.perFile" label="Undo copies per file" help="Older copies of a file go first." suffix="copies" :fallback="20" :min="1"
        testid="fs-snapshots-per-file" @update:model-value="snapshots({ perFile: $event ?? 20 })"
      />
      <ConfigNumber
        :model-value="config.snapshots?.totalMb" label="Space for undo copies" help="In all; the oldest copies go first." kind="size" :units="MB_UNITS" :fallback="500" :min="1"
        testid="fs-snapshots-total" @update:model-value="snapshots({ totalMb: $event ?? 500 })"
      />
      <ConfigPathPicker
        v-model="self" label="Its own source folder" help="Only for working on fs itself: it can then change its own code and restart. Leave empty otherwise."
        :required="false" :list="list" :check="check" placeholder="Leave empty" testid="fs-self"
      />
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.head { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; }
.rules { display: grid; gap: var(--space-1); color: var(--text-dim); font-size: var(--text-sm); }
.rules ul { display: grid; gap: 2px; margin: 0; padding-left: var(--space-5); }
.lead { color: var(--text); font-weight: var(--weight-medium); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
</style>
