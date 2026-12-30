<script setup lang="ts">
/**
 * Settings › Updates › Backups (admins): back up the whole hub now (its data, keys, files, systems and their stores,
 * while it keeps working), with an optional passphrase that seals the keys; the backup being made, step by step; the
 * backups the hub keeps; and how to put one back (`fnloom restore`, on a stopped hub).
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiCodeBlock, UiInput, UiSwitch, relativeTime } from '../ui/index.ts';
import { useNow } from '../ui/now.ts';

const { backups, toasts } = useStores();
const view = backups.view;
const now = useNow(30_000);
const current = computed(() => view.value?.current);
const sealed = ref(false);
const passphrase = ref('');
const passphraseProblem = computed(() => (sealed.value && passphrase.value.length > 0 && passphrase.value.length < 8 ? 'At least 8 characters' : ''));
const canStart = computed(() => current.value === undefined && !backups.acting.busy.value && (!sealed.value || passphrase.value.length >= 8));
const percent = computed(() => {
  const c = current.value;
  return c === undefined || c.total === 0 ? undefined : Math.min(100, Math.round((c.done / c.total) * 100));
});
const restoreCommand = computed(() => `fnloom restore ${view.value?.backups[0]?.path ?? '<backup folder>'}`);

/** Bytes in a few characters. */
function size(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(1)} ${units[unit] ?? 'TB'}`;
}

async function backUp(): Promise<void> {
  if ((await backups.make(sealed.value ? passphrase.value : undefined)).ok) {
    passphrase.value = '';
    toasts.ok('Backup started');
  }
}

// while a backup is being made, ask again every couple of seconds
let timer: ReturnType<typeof setInterval> | undefined;
let wasRunning = false;
onMounted(() => {
  void backups.load();
  timer = setInterval(() => {
    if (current.value === undefined) return;
    wasRunning = true;
    void backups.load().then(() => {
      if (wasRunning && current.value === undefined) { wasRunning = false; if (view.value?.failed === undefined) toasts.ok('Backup made'); }
    });
  }, 2_000);
});
onBeforeUnmount(() => { clearInterval(timer); });
</script>

<template>
  <UiCard title="Backups" subtitle="Everything this hub holds, to start it again on this computer or another one." data-testid="backups-card">
    <div v-if="current" class="progress" data-testid="backups-current">
      <p class="line"><strong>Backing up</strong> · {{ current.step }}<template v-if="percent !== undefined"> · {{ percent }}%</template></p>
      <p class="dim">{{ size(current.done) }} of {{ size(current.total) }} copied. fnloom keeps working meanwhile.</p>
      <div class="bar" role="progressbar" :aria-valuenow="percent ?? 0" aria-valuemin="0" aria-valuemax="100"><span :style="{ width: `${percent ?? 0}%` }" /></div>
    </div>
    <UiBanner v-if="view?.failed" tone="danger" data-testid="backups-failed">The last backup failed ({{ relativeTime(view.failed.at, now) }}): {{ view.failed.error }}</UiBanner>
    <UiBanner v-if="backups.acting.problem.value !== ''" tone="danger">{{ backups.acting.problem.value }}</UiBanner>
    <UiBanner v-if="view?.databaseExternal" tone="neutral" data-testid="backups-external">Your database is backed up by your organization's own backups; these hold everything else.</UiBanner>

    <ul v-if="(view?.backups.length ?? 0) > 0" class="list" data-testid="backups-list">
      <li v-for="backup in view?.backups ?? []" :key="backup.name">
        <span>{{ new Date(backup.madeAt).toLocaleString() }}</span>
        <span class="dim">{{ size(backup.bytes) }} · fnloom {{ backup.version }}</span>
        <UiBadge :tone="backup.keys === 'sealed' ? 'ok' : 'neutral'">{{ backup.keys === 'sealed' ? 'Keys sealed' : backup.keys === 'plain' ? 'Keys included' : 'No keys' }}</UiBadge>
      </li>
    </ul>
    <p v-else-if="view && !current" class="dim" data-testid="backups-none">No backups yet.</p>
    <p v-if="view" class="dim where">Kept in <code>{{ view.folder }}</code>, the newest {{ view.keep }}. Copy them to another disk or computer to be safe from this one failing.</p>

    <UiSwitch v-model="sealed" label="Seal the keys with a passphrase" description="The keys open your Vault and saved secrets. Sealed, the backup can't open them without the passphrase, and putting it back needs it: keep it somewhere safe." data-testid="backups-seal" />
    <UiInput v-if="sealed" v-model="passphrase" type="password" label="Passphrase" :error="passphraseProblem" autocomplete="new-password" data-testid="backups-passphrase" />

    <details class="how" data-testid="backups-restore-how">
      <summary>Putting a backup back</summary>
      <p class="dim">Stop fnloom, then run this on the computer the hub runs on. What is there now is moved aside, not deleted. Then start fnloom again.</p>
      <UiCodeBlock :code="restoreCommand" language="sh" wrap />
    </details>
    <template #footer>
      <UiButton icon="download" :disabled="!canStart" data-testid="backups-make" @click="backUp">Back up now</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.line { margin: 0; }
.dim { color: var(--text-dim); }
.where { margin-top: var(--space-2); overflow-wrap: anywhere; }
.list { display: grid; gap: var(--space-2); margin: var(--space-2) 0 0; padding: 0; list-style: none; }
.list li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); overflow-wrap: anywhere; }
.progress { display: grid; gap: var(--space-2); margin-bottom: var(--space-3); }
.bar { height: 6px; border-radius: 3px; background: var(--surface-3); overflow: hidden; }
.bar > span { display: block; height: 100%; background: var(--accent); transition: width 0.3s; }
.how { margin-top: var(--space-3); }
.how summary { cursor: pointer; }
.how p { margin: var(--space-2) 0; }
</style>
