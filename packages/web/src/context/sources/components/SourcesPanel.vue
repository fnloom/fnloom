<script setup lang="ts">
/**
 * The Context page's Sources tab: the sources of the chosen group and the groups under it (or, for every group, a
 * read-only list of every source the person can see, each naming its group), each with what it is doing (live), how
 * many files it took and left, its schedule and its spend. A manager of the group adds a source (`SourceWizard`) and
 * pauses or resumes all of the group's sources in one click. A source paused because its sign-in stopped working says
 * it needs signing in again. Choosing a source opens it (`SourceDetail`, `?source=`).
 */
import { ContextSourceId, type ContextGroupView, type ContextSourceView } from '@fnloom/core';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import LoadState from '../../../admin/components/LoadState.vue';
import { useStores } from '../../../state/stores.ts';
import { UiBadge, UiButton, UiIcon, relativeTime } from '../../../ui/index.ts';
import { useNow } from '../../../ui/now.ts';
import { budgetText, KIND_ICONS, scheduleText, STATE_WORDS } from '../logic/sources.ts';
import type { SourcePick } from '../state/sources.ts';
import SourceDetail from './SourceDetail.vue';
import SourceWizard from './SourceWizard.vue';

const props = withDefaults(defineProps<{
  /** The chosen group ('' for every group). */
  group: string;
  /** Every group the person sees (the Context page's tree). */
  groups: readonly ContextGroupView[];
  me?: string | undefined;
}>(), { me: undefined });
/** The open source's id ('' for the list). */
const open = defineModel<string>('source', { required: true });
const { sources, toasts } = useStores();
const now = useNow();

const openId = computed(() => ContextSourceId.safeParse(open.value).data);
const everyGroup = computed(() => props.group === '');
const chosen = computed(() => props.groups.find((one) => one.id === props.group));
const manages = computed(() => chosen.value?.level === 'manage');
const managed = computed(() => props.groups.filter((one) => one.level === 'manage').map((one) => ({ value: one.id, label: one.path.join(' › ') || one.name })));
const list = computed(() => sources.list.value.value ?? []);
const kinds = computed(() => sources.kinds.value.value ?? []);
const adding = ref(false);
const anyRunning = computed(() => list.value.some((one) => stateOf(one) !== 'paused'));

onMounted(() => { void sources.loadKinds(); });
const stop = sources.follow();
onUnmounted(stop);
watch(() => props.group, (group) => { void sources.load(group === '' ? {} : { group, sub: true }); }, { immediate: true });

/** Why a source is paused now (live, else as loaded). */
function pausedFor(view: ContextSourceView): string | undefined {
  const live = sources.live.value.get(view.source.id);
  return (live === undefined ? view.source.paused : live.paused)?.why;
}

function stateOf(view: ContextSourceView): ContextSourceView['source']['state'] {
  return sources.live.value.get(view.source.id)?.state ?? view.source.state;
}

async function pauseAll(paused: boolean): Promise<void> {
  const result = await sources.pause({ group: props.group, paused });
  if (!result.ok) { toasts.error(paused ? "Couldn't pause them" : "Couldn't resume them", result.problem); return; }
  toasts.ok(paused ? `Paused ${String(result.value.changed.length)}` : `Resumed ${String(result.value.changed.length)}`);
}

async function start(view: ContextSourceView, pick: SourcePick): Promise<void> {
  open.value = view.source.id;
  const result = await sources.sync(view, pick);
  if (result.ok) { toasts.ok('Import started', 'Decisions and imports show here as they happen.'); } else { toasts.error("Couldn't start the import", result.problem); }
}
</script>

<template>
  <div class="sources" data-testid="sources-panel">
    <SourceDetail v-if="openId !== undefined" :id="openId" :store="sources" :me="me" @back="open = ''" />
    <template v-else>
      <header class="head">
        <p class="dim">
          {{ everyGroup ? 'Every source you can see. Choose a group to add one.' : `Files imported as context into ${chosen?.name ?? 'this group'} and the groups under it.` }}
        </p>
        <div class="actions">
          <UiButton v-if="!everyGroup && manages && list.length > 0" variant="ghost" :icon="anyRunning ? 'pause' : 'play'" :loading="sources.pausing.busy.value" data-testid="sources-pause-all" @click="pauseAll(anyRunning)">
            {{ anyRunning ? 'Pause all' : 'Resume all' }}
          </UiButton>
          <UiButton v-if="!everyGroup && manages" variant="primary" icon="plus" data-testid="sources-add" @click="adding = true">Add source</UiButton>
        </div>
      </header>
      <LoadState
        :loading="sources.list.loading.value && sources.list.value.value === undefined" :problem="sources.list.problem.value" :ready="sources.list.value.value !== undefined" :empty="list.length === 0"
        empty-title="No sources yet" :empty-body="everyGroup ? 'Sources bring files in as context: a zip, files, or a folder on your computer.' : manages ? 'Add a zip, files or a folder on your computer; only the files you want become context.' : 'Nobody added a source to this group.'"
        empty-icon="folder" @retry="sources.load()"
      >
        <ul class="list">
          <li v-for="view in list" :key="view.source.id">
            <button type="button" class="card" :data-source="view.source.id" data-testid="source-card" @click="open = view.source.id">
              <UiIcon :name="KIND_ICONS[view.source.kind]" :size="20" />
              <span class="text">
                <strong>{{ view.source.name }}</strong>
                <span class="dim">
                  <template v-if="everyGroup || view.source.group !== group">{{ view.groupName }} · </template>{{ scheduleText(view.source.schedule) }}<template v-if="view.source.lastSync !== undefined"> · synced {{ relativeTime(view.source.lastSync, now) }}</template>
                </span>
                <span v-if="pausedFor(view) === 'connection'" class="warn" data-testid="source-card-signin">Needs you to sign in again</span>
                <span class="dim">{{ (view.counts.included ?? 0).toLocaleString('en-US') }} included · {{ (view.counts.pending ?? 0).toLocaleString('en-US') }} undecided · {{ (view.counts.excluded ?? 0).toLocaleString('en-US') }} excluded<template v-if="view.held > 0"> · {{ view.held }} held</template> · {{ budgetText(view.source, view.spent) }}</span>
              </span>
              <UiBadge :tone="STATE_WORDS[stateOf(view)].tone" dot :live="STATE_WORDS[stateOf(view)].live">{{ STATE_WORDS[stateOf(view)].label }}</UiBadge>
            </button>
          </li>
        </ul>
      </LoadState>
    </template>
    <SourceWizard v-model:open="adding" :store="sources" :kinds="kinds" :groups="managed" :default-group="group" @start="start" />
  </div>
</template>

<style scoped>
.sources { display: grid; gap: var(--space-3); min-width: 0; }
.head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; justify-content: space-between; }
.actions { display: flex; gap: var(--space-2); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.card {
  display: flex; gap: var(--space-3); align-items: center; width: 100%; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg);
  background: var(--surface); color: var(--text); text-align: left; cursor: pointer; box-shadow: var(--shadow-sm);
}
.card:hover { border-color: var(--accent); }
.text { display: grid; flex: 1; gap: 2px; min-width: 0; }
.warn { color: var(--warn); font-size: var(--text-sm); font-weight: var(--weight-medium); }
</style>
