<script setup lang="ts">
/**
 * The Files page (`/s/fs/files`): browse the files of the machines the person can use, and open one to read it. Every
 * connected fs instance is a machine; the hub's `systemInstances` lists those the person may see, and a picker on top
 * chooses one when there are several. The machine's files are the Machines page's Files tab (`MachineFiles`): its
 * roots, folders and files, read live as the person under fs's folder and sensitive-file rules.
 *
 * A chat card's "Open in files" comes here with the machine (`?on=`), the path as the fn named it (`?find=`) and the
 * lines it changed or read (`?line=12-18`); the machine says where that is, and the file opens with those lines marked.
 */
import { SystemName, type PageInstance } from '@fnloom/core';
import type { PageViewOf, SelectChoice } from '@fnloom/sdk';
import { computed, onMounted, ref, shallowRef } from 'vue';
import { fs, type FsContract } from '../../shared/index.ts';
import MachineFiles from './MachineFiles.vue';
import { problemText } from './metrics.ts';

const view = defineProps<PageViewOf<FsContract>>();
const host = view.host;
const { Frame, Select, Badge, LoadState, Empty } = host.components;

const instances = shallowRef<readonly PageInstance[]>([]);
const loading = ref(true);
const problem = ref('');

const on = host.query.bind('on');
const current = computed((): PageInstance | undefined => instances.value.find((i) => i.instance === on.value) ?? instances.value.find((i) => i.online) ?? instances.value[0]);
const choices = computed((): SelectChoice[] => instances.value.map((i) => ({ value: i.instance, label: i.online ? i.instance : `${i.instance} (offline)` })));

async function load(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    instances.value = await host.hub.caller('systemInstances').call({ system: SystemName.parse(fs.name) });
  } catch (error) {
    problem.value = problemText(error, 'The machines could not be read.');
  } finally {
    loading.value = false;
  }
}
onMounted(() => { void load(); });

/** Another machine: its own place, so nothing of this one's folder or file is carried over. */
function pick(value: string): void {
  host.query.set({ on: value, dir: undefined, open: undefined, pane: undefined, fview: undefined, rev: undefined, fq: undefined, find: undefined, line: undefined }, { push: true });
}
</script>

<template>
  <Frame title="Files" description="Browse the files on your machines, and open one to read it." width="wide" keep-title>
    <LoadState :loading="loading" :problem="problem" :ready="instances.length > 0" :empty="!loading && problem === '' && instances.length === 0" @retry="load">
      <template #empty>
        <Empty icon="folder" title="No files to show yet" body="Files show here once a machine running the files system (fs) is paired with the hub and you can use it." />
      </template>
      <div v-if="current && instances.length > 1" class="picker" data-testid="files-machine">
        <Select :model-value="current.instance" :options="choices" label="Machine" hide-label data-testid="files-machine-select" @update:model-value="pick" />
        <Badge :tone="current.online ? 'ok' : 'neutral'" dot>{{ current.online ? 'Online' : 'Offline' }}</Badge>
        <span v-if="current.description" class="desc">{{ current.description }}</span>
      </div>
      <MachineFiles v-if="current" :key="current.instance" :host="host" :instance="current.instance" :online="current.online" />
    </LoadState>
  </Frame>
</template>

<style scoped>
.picker { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); margin-bottom: var(--space-3); }
.picker > :first-child { flex: 0 1 320px; min-width: 0; }
.desc { color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
@media (max-width: 559.98px) { .picker > :first-child { flex: 1 1 100%; } }
</style>
