<script setup lang="ts">
/**
 * One source: what it is doing (live), its counters, what it spent against its budget, and what can be done to it by
 * who may (sync it now from a zip, files or its folder, or a cloud service the hub lists itself; a dry run first; pause or resume; re-evaluate after its
 * decision instructions changed, with a preview; change it; remove it with everything it imported). While this browser
 * syncs it, a banner asks to keep the tab open; a sync cut short offers to finish uploading. Tabs: its files (the
 * ledger), its versions (each sync's receipt, and rolling back to one, previewed first) and its audit notes. A source
 * paused because its sign-in stopped working says so, and signing in again (the wizard on its sign-in) resumes it.
 */
import type { ContextSourceId, SourcePreview, SourceReevaluateResult, SourceRollbackResult } from '@fnloom/core';
import { computed, onUnmounted, ref, watch } from 'vue';
import { UiBadge, UiBanner, UiButton, UiDialog, UiTabs, fullTime, relativeTime, type TabItem } from '../../../ui/index.ts';
import LoadState from '../../../admin/components/LoadState.vue';
import { useStores } from '../../../state/stores.ts';
import { useNow } from '../../../ui/now.ts';
import {
  budgetShare, budgetText, countRows, decidedByText, DECISION_WORDS, estimateText, filesText, formatCost, KIND_WORDS, listedByHub, scheduleText, STATE_WORDS,
} from '../logic/sources.ts';
import type { FolderHandle } from '../logic/handles.ts';
import type { SourcePick, SourcesStore } from '../state/sources.ts';
import SourceLedger from './SourceLedger.vue';
import SourcePicker from './SourcePicker.vue';
import SourcePreviewCard from './SourcePreviewCard.vue';
import SourceWizard from './SourceWizard.vue';

const props = withDefaults(defineProps<{ store: SourcesStore; id: ContextSourceId; me?: string | undefined }>(), { me: undefined });
const emit = defineEmits<{ back: [] }>();
const { toasts } = useStores();
const now = useNow();

type Tab = 'files' | 'versions' | 'audit';
const tab = ref<Tab>('files');
const view = computed(() => props.store.view.value.value);
const source = computed(() => view.value?.source);
const live = computed(() => (source.value === undefined ? undefined : props.store.live.value.get(source.value.id)));
const state = computed(() => live.value?.state ?? source.value?.state ?? 'idle');
const look = computed(() => STATE_WORDS[state.value]);
const paused = computed(() => live.value?.paused ?? source.value?.paused);
const counts = computed(() => (live.value === undefined ? [] : countRows(live.value.counts)));
const spent = computed(() => Math.max(view.value?.spent ?? 0, live.value?.cost ?? 0));
const share = computed(() => (source.value === undefined ? undefined : budgetShare(source.value, spent.value)));
const client = computed(() => props.store.client.progress.value);
const syncingHere = computed(() => client.value !== undefined && client.value.source === props.id && props.store.client.running);
const kept = ref<FolderHandle | undefined>(undefined);
const stillWanted = ref(0);
const tabs = computed<TabItem<Tab>[]>(() => [
  { value: 'files', label: 'Files', icon: 'file', count: Object.values(view.value?.counts ?? {}).reduce((sum, one) => sum + one, 0) },
  { value: 'versions', label: 'Versions', icon: 'clock' },
  { value: 'audit', label: 'Audit', icon: 'list' },
]);

watch(() => props.id, (id) => { void open(id); }, { immediate: true });
const stopFollowing = props.store.follow();
onUnmounted(stopFollowing);

async function open(id: ContextSourceId): Promise<void> {
  await props.store.open(id);
  if (source.value?.kind === 'local-folder') { kept.value = await props.store.keptFolder(id, false).catch(() => undefined); }
  stillWanted.value = props.store.client.running ? 0 : await props.store.stillWanted(id);
}

// ─── Syncing ───

async function syncFrom(pick: SourcePick): Promise<void> {
  if (view.value === undefined) { return; }
  const result = await props.store.sync(view.value, pick);
  if (!result.ok) { toasts.error("Couldn't sync it", result.problem); return; }
  const done = props.store.client.progress.value;
  toasts.ok('Sync sent', done === undefined || pick.kind === 'zip' || pick.kind === 'hub' ? 'The hub is deciding and importing; this page follows along.' : `${filesText(done.listed, 'name')} sent, ${filesText(done.uploaded)} uploaded.`);
  stillWanted.value = 0;
  if (pick.kind === 'folder') { kept.value = pick.handle; }
}

async function syncKept(): Promise<void> {
  const handle = await props.store.keptFolder(props.id, true);
  if (handle === undefined) { toasts.error('The folder isn’t available', 'Choose it again.'); kept.value = undefined; return; }
  await syncFrom({ kind: 'folder', handle });
}

async function resumeFrom(pick: SourcePick): Promise<void> {
  if (view.value === undefined) { return; }
  const result = await props.store.resume(view.value, pick);
  if (!result.ok) { toasts.error("Couldn't finish the upload", result.problem); return; }
  stillWanted.value = await props.store.stillWanted(props.id);
  toasts.ok('Upload finished');
}

async function resumeKept(): Promise<void> {
  const handle = await props.store.keptFolder(props.id, true);
  if (handle !== undefined) { await resumeFrom({ kind: 'folder', handle }); }
}

const previewOpen = ref(false);
const preview = ref<SourcePreview | undefined>(undefined);
async function dryRun(pick: SourcePick): Promise<void> {
  if (view.value === undefined) { return; }
  const result = await props.store.dryRun(view.value, pick);
  if (!result.ok) { toasts.error("Couldn't preview it", result.problem); return; }
  preview.value = result.value;
  previewOpen.value = true;
}
async function dryRunKept(): Promise<void> {
  const handle = await props.store.keptFolder(props.id, true);
  if (handle !== undefined) { await dryRun({ kind: 'folder', handle }); }
}

// ─── Pause, re-evaluate, change, remove ───

async function togglePause(): Promise<void> {
  const pausing = state.value !== 'paused';
  const result = await props.store.pause({ source: props.id, paused: pausing });
  if (result.ok) { toasts.ok(pausing ? 'Paused' : 'Resumed'); } else { toasts.error(pausing ? "Couldn't pause it" : "Couldn't resume it", result.problem); }
}

const reevaluateOpen = ref(false);
const reevaluation = ref<SourceReevaluateResult | undefined>(undefined);
async function previewReevaluate(sample = false): Promise<void> {
  reevaluateOpen.value = true;
  const result = await props.store.reevaluate(props.id, false, sample);
  if (result.ok) { reevaluation.value = result.value; } else { toasts.error("Couldn't preview re-evaluating", result.problem); }
}
async function reevaluate(): Promise<void> {
  const result = await props.store.reevaluate(props.id, true);
  reevaluateOpen.value = false;
  if (result.ok) { toasts.ok('Re-evaluating', 'Decisions stream in as the decider answers.'); } else { toasts.error("Couldn't re-evaluate", result.problem); }
}

const editing = ref(false);
/** The wizard opens on the sign-in (signing in again). */
const reconnecting = ref(false);
function change(): void { reconnecting.value = false; editing.value = true; }
function signInAgain(): void { reconnecting.value = true; editing.value = true; }
async function saved(_view: unknown, logicChanged: boolean): Promise<void> {
  // signed in again: a source paused for its sign-in goes on
  if (reconnecting.value && paused.value?.why === 'connection') {
    const resumed = await props.store.pause({ source: props.id, paused: false });
    if (resumed.ok) { toasts.ok('Signed in again', 'The source is running again.'); } else { toasts.error("Couldn't resume it", resumed.problem); }
  } else {
    toasts.ok('Source saved');
  }
  reconnecting.value = false;
  if (logicChanged) { void previewReevaluate(); }
}

const removing = ref(false);
async function remove(): Promise<void> {
  removing.value = false;
  const result = await props.store.remove(props.id);
  if (!result.ok) { toasts.error("Couldn't remove it", result.problem); return; }
  toasts.ok('Source removed', `${filesText(result.value.items, 'context item')} removed for good.`);
  emit('back');
}

// ─── Versions ───

const rollbackOpen = ref(false);
const rollbackTo = ref(0);
const rollback = ref<SourceRollbackResult | undefined>(undefined);
async function previewRollback(to: number): Promise<void> {
  rollbackTo.value = to;
  rollback.value = undefined;
  rollbackOpen.value = true;
  const result = await props.store.rollback(props.id, to, false);
  if (result.ok) { rollback.value = result.value; } else { toasts.error("Couldn't preview the rollback", result.problem); }
}
async function doRollback(): Promise<void> {
  const result = await props.store.rollback(props.id, rollbackTo.value, true);
  rollbackOpen.value = false;
  if (result.ok) { toasts.ok(`Rolled back to version ${String(rollbackTo.value)}`, 'The source is paused; resume it when ready.'); } else { toasts.error("Couldn't roll it back", result.problem); }
}

const kinds = computed(() => props.store.kinds.value.value ?? []);
/** The hub lists the source's files itself (a cloud service): nothing to pick to sync. */
const hubLists = computed(() => {
  const kind = source.value?.kind;
  if (kind === undefined) { return false; }
  const info = kinds.value.find((one) => one.kind === kind);
  return info === undefined ? !(['zip', 'files', 'local-folder'] as const).some((one) => one === kind) : listedByHub(info);
});
</script>

<template>
  <div class="detail" data-testid="source-detail">
    <UiButton variant="ghost" size="sm" icon="chevron-left" data-testid="source-back" @click="emit('back')">Every source</UiButton>
    <LoadState :loading="store.view.loading.value && view === undefined" :problem="store.view.problem.value" :ready="view !== undefined" :empty="false" @retry="open(id)">
      <template v-if="view !== undefined && source !== undefined">
        <header class="head">
          <div class="title">
            <h3>{{ source.name }}</h3>
            <p class="dim">{{ KIND_WORDS[source.kind] }} · into {{ view.groupName }} · {{ scheduleText(source.schedule) }}<template v-if="source.lastSync !== undefined"> · synced {{ relativeTime(source.lastSync, now) }}</template></p>
          </div>
          <UiBadge :tone="look.tone" dot :live="look.live" data-testid="source-state">{{ look.label }}</UiBadge>
        </header>

        <UiBanner v-if="paused?.why === 'connection'" tone="warn" data-testid="source-paused">
          Needs you to sign in again: its sign-in stopped working, so it is paused.<template v-if="paused.note"> {{ paused.note }}</template>
          <template v-if="view.canManage" #actions>
            <UiButton size="sm" variant="primary" icon="link" data-testid="source-reconnect" @click="signInAgain">Sign in again</UiButton>
            <UiButton size="sm" variant="ghost" icon="play" :loading="store.pausing.busy.value" data-testid="source-reconnect-resume" @click="togglePause">Resume</UiButton>
          </template>
        </UiBanner>
        <UiBanner v-else-if="paused !== undefined" tone="warn" data-testid="source-paused">
          {{ paused.why === 'budget' ? 'Paused: it reached its budget. Raise the budget or resume it.' : paused.why === 'rollback' ? 'Paused after a rollback.' : 'Paused.' }}
          <template v-if="paused.note"> {{ paused.note }}</template>
        </UiBanner>
        <UiBanner v-if="source.error" tone="danger">{{ source.error }}</UiBanner>
        <UiBanner v-if="syncingHere && client !== undefined" tone="accent" icon="upload" data-testid="source-keep-open">
          Keep this tab open while it syncs. {{ filesText(client.listed, 'name') }} sent · {{ client.uploaded }} of {{ client.wanted }} uploaded<template v-if="client.failed > 0"> · {{ client.failed }} failed</template><template v-if="client.phase === 'waiting'"> · waiting for decisions</template>.
          <template #actions><UiButton size="sm" variant="ghost" @click="store.client.cancel()">Stop</UiButton></template>
        </UiBanner>
        <UiBanner v-else-if="stillWanted > 0 && view.canSync" tone="warn" data-testid="source-resume">
          {{ filesText(stillWanted) }} from the last sync still wait to be uploaded.
          <template #actions>
            <UiButton v-if="kept !== undefined" size="sm" @click="resumeKept">Finish uploading</UiButton>
            <SourcePicker v-else :kind="source.kind" label="Choose it again to finish" @picked="resumeFrom" />
          </template>
        </UiBanner>

        <div class="numbers">
          <div v-for="decision in (['included', 'pending', 'excluded', 'ruled-out'] as const)" :key="decision" class="number">
            <span class="dim">{{ DECISION_WORDS[decision].label }}</span><strong>{{ (view.counts[decision] ?? 0).toLocaleString('en-US') }}</strong>
          </div>
          <div v-if="view.held > 0" class="number"><span class="dim">Held</span><strong>{{ view.held }}</strong></div>
          <div v-if="view.failed > 0" class="number"><span class="dim">Failed</span><strong>{{ view.failed }}</strong></div>
          <div class="number spend">
            <span class="dim">{{ budgetText(source, spent) }}</span>
            <span v-if="share !== undefined" class="bar" role="meter" :aria-valuenow="Math.round(share * 100)" aria-valuemin="0" aria-valuemax="100" aria-label="Budget used"><span :style="{ width: `${share * 100}%` }" :class="{ high: share >= 0.8 }" /></span>
          </div>
        </div>
        <p v-if="counts.length > 0 && look.live" class="live dim" data-testid="source-live">This sync: <span v-for="row in counts" :key="row.key">{{ row.label }} {{ row.value }} </span> · {{ formatCost(live?.cost ?? 0) }}</p>

        <div class="actions">
          <template v-if="view.canSync && !syncingHere && hubLists">
            <UiButton variant="primary" icon="refresh" :loading="store.syncing.busy.value" data-testid="source-sync-hub" @click="syncFrom({ kind: 'hub' })">Sync now</UiButton>
            <UiButton variant="ghost" icon="eye" :loading="store.previewing.busy.value" data-testid="source-dry-run-hub" @click="dryRun({ kind: 'hub' })">Dry run</UiButton>
          </template>
          <template v-else-if="view.canSync && !syncingHere">
            <UiButton v-if="source.kind === 'local-folder' && kept !== undefined" variant="primary" icon="refresh" :loading="store.syncing.busy.value" data-testid="source-sync-kept" @click="syncKept">Sync now</UiButton>
            <SourcePicker :kind="source.kind" :variant="source.kind === 'local-folder' && kept !== undefined ? 'ghost' : 'primary'" :label="source.kind === 'zip' ? 'Upload a zip to sync' : source.kind === 'files' ? 'Choose files to sync' : kept === undefined ? 'Choose the folder to sync' : 'Choose another folder'" :disabled="store.syncing.busy.value" @picked="syncFrom" />
            <UiButton v-if="source.kind === 'local-folder' && kept !== undefined" variant="ghost" icon="eye" :loading="store.previewing.busy.value" @click="dryRunKept">Dry run</UiButton>
            <SourcePicker v-else :kind="source.kind" variant="ghost" label="Dry run…" :disabled="store.previewing.busy.value" @picked="dryRun" />
          </template>
          <template v-if="view.canManage">
            <UiButton variant="ghost" :icon="state === 'paused' ? 'play' : 'pause'" :loading="store.pausing.busy.value" data-testid="source-pause" @click="togglePause">{{ state === 'paused' ? 'Resume' : 'Pause' }}</UiButton>
            <UiButton v-if="source.decide.by !== 'none'" variant="ghost" icon="refresh" data-testid="source-reevaluate" @click="previewReevaluate()">Re-evaluate</UiButton>
            <UiButton variant="ghost" icon="settings" data-testid="source-edit" @click="change">Change</UiButton>
            <UiButton variant="ghost" icon="trash" data-testid="source-remove" @click="removing = true">Remove</UiButton>
          </template>
        </div>

        <div v-if="store.decided.value.length > 0" class="decided" data-testid="source-decided" aria-live="polite">
          <h4>Just decided</h4>
          <ul>
            <li v-for="one in store.decided.value.slice(0, 8)" :key="one.path + one.decision">
              <UiBadge :tone="DECISION_WORDS[one.decision].tone">{{ DECISION_WORDS[one.decision].label }}</UiBadge>
              <code>{{ one.path }}</code><span class="dim">{{ decidedByText(one.by, me) }}<template v-if="one.reason"> · {{ one.reason }}</template></span>
            </li>
          </ul>
        </div>

        <UiTabs v-model="tab" :tabs="tabs" label="Source sections">
          <template #default="{ value }">
            <SourceLedger v-if="value === 'files'" :store="store" :view="view" :me="me" @done="(text, detail) => toasts.ok(text, detail)" @failed="(text, detail) => toasts.error(text, detail)" />
            <div v-else-if="value === 'versions'" class="versions" data-testid="source-versions">
              <LoadState :loading="store.syncs.loading.value" :problem="store.syncs.problem.value" :ready="store.syncs.value.value !== undefined" :empty="(store.syncs.value.value?.items.length ?? 0) === 0" empty-title="No versions yet" empty-body="Each sync is a version, with its receipt." empty-icon="clock" @retry="store.loadSyncs()">
                <ul>
                  <li v-for="sync in store.syncs.value.value?.items ?? []" :key="sync.id">
                    <div class="sync-head">
                      <strong>Version {{ sync.number }}</strong>
                      <UiBadge :tone="sync.status === 'done' ? 'ok' : sync.status === 'failed' ? 'danger' : sync.status === 'running' ? 'accent' : 'neutral'">{{ { running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Stopped' }[sync.status] }}</UiBadge>
                      <span class="dim">{{ { sync: 'Sync', reevaluate: 'Re-evaluation', rollback: `Rollback to version ${String(sync.to ?? 0)}` }[sync.mode] }} · <span :title="fullTime(sync.startedAt)">{{ relativeTime(sync.startedAt, now) }}</span></span>
                      <UiButton v-if="view.canManage && sync.status === 'done' && sync.number < source.version" size="sm" variant="ghost" icon="undo" :data-testid="`source-rollback-${sync.number}`" @click="previewRollback(sync.number)">Roll back to this</UiButton>
                    </div>
                    <p class="dim receipt">
                      <span v-for="row in countRows(sync.counts)" :key="row.key">{{ row.label }} {{ row.value }} · </span>
                      Deciding {{ formatCost(sync.cost.decide + sync.cost.llm) }}<template v-if="sync.cost.convert > 0"> · converting {{ formatCost(sync.cost.convert) }}</template> · {{ filesText(sync.cost.calls, 'call') }}
                    </p>
                    <p v-if="sync.error" class="error">{{ sync.error }}</p>
                  </li>
                </ul>
              </LoadState>
            </div>
            <div v-else class="audit" data-testid="source-audit">
              <LoadState :loading="store.audit.loading.value" :problem="store.audit.problem.value" :ready="store.audit.value.value !== undefined" :empty="(store.audit.value.value?.items.length ?? 0) === 0" empty-title="Nothing yet" empty-icon="list" @retry="store.loadAudit()">
                <ul>
                  <li v-for="line in store.audit.value.value?.items ?? []" :key="line.id"><span class="dim" :title="fullTime(line.at)">{{ relativeTime(line.at, now) }}</span> {{ line.note }}</li>
                </ul>
              </LoadState>
            </div>
          </template>
        </UiTabs>

        <SourceWizard v-model:open="editing" :store="store" :kinds="kinds" :groups="[]" :source="view" :reconnect="reconnecting" @saved="saved" />

        <UiDialog v-model:open="previewOpen" title="Dry run" description="What a sync would do now. Nothing was kept." width="640px">
          <SourcePreviewCard v-if="preview !== undefined" :preview="preview" />
          <template #footer><UiButton variant="primary" @click="previewOpen = false">Close</UiButton></template>
        </UiDialog>

        <UiDialog v-model:open="reevaluateOpen" title="Re-evaluate" description="Ask again about every file a model or LLM decided, and every undecided one. Your own decisions are never asked about again." width="600px">
          <div v-if="reevaluation !== undefined" class="reeval" data-testid="source-reevaluate-preview">
            <p>{{ filesText(reevaluation.modelDecided) }} a model decided and {{ filesText(reevaluation.pending) }} still undecided would be asked again. {{ filesText(reevaluation.personal) }} decided by people stay as they are.</p>
            <p>{{ estimateText({ toDecide: reevaluation.modelDecided + reevaluation.pending, calls: reevaluation.calls, estimate: reevaluation.estimate }) }}</p>
            <UiBanner v-if="reevaluation.problem" tone="warn">{{ reevaluation.problem }}</UiBanner>
            <div v-if="reevaluation.flips !== undefined">
              <h4>From one batch, these would change</h4>
              <p v-if="reevaluation.flips.length === 0" class="dim">Nothing in the batch would change.</p>
              <ul>
                <li v-for="flip in reevaluation.flips" :key="flip.path"><code>{{ flip.path }}</code>: {{ DECISION_WORDS[flip.from].label }} → {{ DECISION_WORDS[flip.to].label }}<span v-if="flip.reason" class="dim"> · {{ flip.reason }}</span></li>
              </ul>
            </div>
            <UiBanner tone="warn">Files that flip to excluded are removed for good.</UiBanner>
          </div>
          <p v-else class="dim">Working it out…</p>
          <template #footer>
            <UiButton variant="ghost" @click="reevaluateOpen = false">Cancel</UiButton>
            <UiButton variant="ghost" :loading="store.reevaluating.busy.value" @click="previewReevaluate(true)">Try one batch</UiButton>
            <UiButton variant="primary" icon="refresh" :disabled="reevaluation === undefined" :loading="store.reevaluating.busy.value" data-testid="source-reevaluate-apply" @click="reevaluate">Re-evaluate</UiButton>
          </template>
        </UiDialog>

        <UiDialog v-model:open="rollbackOpen" role="alertdialog" :title="`Roll back to version ${String(rollbackTo)}?`" width="560px">
          <div v-if="rollback !== undefined" data-testid="source-rollback-preview">
            <ul>
              <li>{{ filesText(rollback.dropped) }} imported since then: their context is removed.</li>
              <li>{{ filesText(rollback.restored) }} changed since then: their earlier content comes back.</li>
              <li>{{ filesText(rollback.undecided) }} a model decided since then: undecided again.</li>
              <li v-if="rollback.lost > 0">{{ filesText(rollback.lost) }} removed since then can’t come back (removal is for good).</li>
            </ul>
            <p class="dim">The source pauses afterwards, so you can change its rules or instructions before it syncs again.</p>
          </div>
          <p v-else class="dim">Working it out…</p>
          <template #footer>
            <UiButton variant="ghost" @click="rollbackOpen = false">Cancel</UiButton>
            <UiButton variant="danger" icon="undo" :disabled="rollback === undefined" :loading="store.rolling.busy.value" data-testid="source-rollback-apply" @click="doRollback">Roll back</UiButton>
          </template>
        </UiDialog>

        <UiDialog v-model:open="removing" role="alertdialog" :title="`Remove ${source.name}?`" width="520px">
          <p>Everything it imported is removed for good: context items, search entries, links, history and stored content. Its audit notes stay. It can’t be undone.</p>
          <template #footer>
            <UiButton variant="ghost" @click="removing = false">Cancel</UiButton>
            <UiButton variant="danger" icon="trash" :loading="store.saving.busy.value" data-testid="source-remove-confirm" @click="remove">Remove the source</UiButton>
          </template>
        </UiDialog>
      </template>
    </LoadState>
  </div>
</template>

<style scoped>
.detail { display: grid; gap: var(--space-3); min-width: 0; }
.detail > :first-child { justify-self: start; }
.head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; justify-content: space-between; }
.title h3 { margin: 0; font-size: var(--text-lg); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
p { margin: 0; }
.numbers { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.number { display: grid; gap: 2px; min-width: 110px; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); }
.number strong { font-size: var(--text-lg); }
.number.spend { flex: 1 1 220px; }
.bar { display: block; height: 6px; border-radius: var(--radius-full); background: var(--border); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--accent); }
.bar span.high { background: var(--warn, #c80); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.decided h4, .reeval h4 { margin: 0 0 var(--space-1); font-size: var(--text-sm); }
.decided ul, .versions ul, .audit ul, .reeval ul { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.decided li { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; font-size: var(--text-sm); }
.versions li, .audit li { padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); }
.sync-head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.receipt { margin-top: var(--space-1); }
.error { color: var(--danger, #c33); }
.reeval { display: grid; gap: var(--space-2); }
code { overflow-wrap: anywhere; }
</style>
