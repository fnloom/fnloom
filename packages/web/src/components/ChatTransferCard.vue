<script setup lang="ts">
/**
 * Settings › Account › Your chats: export every chat of your own as a zip (each as Markdown and JSON, with their files
 * when asked), and import your history from ChatGPT or Claude (the zip their export emails you, or the
 * conversations.json in it) or a fnloom chat's JSON export. Imported chats go in a folder, archived unless you say
 * otherwise; importing the same export again skips what is already here. Says what an import did, with a link to the
 * newest chat it made.
 */
import { ref } from 'vue';
import { links } from '../app/routes.ts';
import { formatBytes } from '../chat/logic/format.ts';
import { importSummary } from '../chat/state/transfer.ts';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput, UiSwitch } from '../ui/index.ts';

const { chat, toasts } = useStores();
const transfer = chat.transfer;

const withFiles = ref(false);
const file = ref<File | undefined>();
const folder = ref('');
const archive = ref(true);
const picker = ref<HTMLInputElement | null>(null);

function chosen(event: Event): void {
  if (!(event.target instanceof HTMLInputElement)) { return; }
  file.value = event.target.files?.[0];
  event.target.value = '';
}

async function exportAll(): Promise<void> {
  const done = await transfer.exportAll(withFiles.value);
  if (done.ok) { toasts.ok('Chats exported', `${String(done.value.chats)} ${done.value.chats === 1 ? 'chat' : 'chats'} in ${done.value.name}.`); }
}

async function runImport(): Promise<void> {
  const picked = file.value;
  if (picked === undefined) { return; }
  const done = await transfer.importFile(picked, picked.name, { folder: folder.value, archive: archive.value });
  if (done.ok) {
    file.value = undefined;
    toasts.ok('Import finished', importSummary(done.value));
  }
}
</script>

<template>
  <UiCard title="Your chats" subtitle="Take your chats with you, or bring your history from ChatGPT or Claude." data-testid="chat-transfer-card">
    <section class="part">
      <h3 class="heading">Export</h3>
      <p class="dim">A zip with each of your chats (archived ones too) as Markdown, to read, and JSON, to keep or import into another hub. To export one chat, use Export chat in its menu.</p>
      <UiSwitch v-model="withFiles" label="Include attached files" description="The files your messages hold go in the zip too, linked from the Markdown." data-testid="export-all-files" />
      <div class="actions">
        <UiButton icon="download" :loading="transfer.exporting.busy.value" data-testid="export-all" @click="exportAll">Export all chats</UiButton>
      </div>
      <UiBanner v-if="transfer.exporting.problem.value !== ''" tone="danger">{{ transfer.exporting.problem.value }}</UiBanner>
    </section>
    <section class="part">
      <h3 class="heading">Import from ChatGPT or Claude</h3>
      <p class="dim">
        Ask for your data export (ChatGPT: Settings › Data controls › Export data; Claude: Settings › Privacy › Export data), then choose the zip
        they email you, or the conversations.json in it. Each conversation becomes a chat you can open and carry on; files they held are named, not copied.
      </p>
      <div class="pick">
        <input ref="picker" class="sr-only" type="file" accept=".zip,.json,application/zip,application/json" tabindex="-1" aria-hidden="true" data-testid="import-input" @change="chosen">
        <UiButton icon="upload" variant="ghost" data-testid="import-choose" @click="picker?.click()">{{ file ? 'Choose another file' : 'Choose the export' }}</UiButton>
        <span v-if="file" class="chosen" data-testid="import-file">{{ file.name }} · {{ formatBytes(file.size) }}</span>
      </div>
      <UiInput v-model="folder" label="Folder" placeholder="From ChatGPT, or From Claude" hint="The folder the chats go in." data-testid="import-folder" />
      <UiSwitch v-model="archive" label="Archive them" description="Keep the chat list for your own chats: archived chats are found and opened under Archived; restore one to carry it on." data-testid="import-archive" />
      <div class="actions">
        <UiButton variant="primary" icon="upload" :disabled="file === undefined" :loading="transfer.importing.busy.value" data-testid="import-start" @click="runImport">
          {{ transfer.uploadProgress.value === undefined ? 'Import' : `Uploading ${String(Math.round(transfer.uploadProgress.value * 100))}%` }}
        </UiButton>
      </div>
      <UiBanner v-if="transfer.importing.problem.value !== ''" tone="danger" data-testid="import-problem">{{ transfer.importing.problem.value }}</UiBanner>
      <div v-if="transfer.lastImport.value" class="result" data-testid="import-result">
        <p class="summary">{{ importSummary(transfer.lastImport.value) }}</p>
        <ul v-if="transfer.lastImport.value.problems.length > 0" class="problems">
          <li v-for="(problem, i) in transfer.lastImport.value.problems" :key="i">{{ problem }}</li>
        </ul>
        <RouterLink v-if="transfer.lastImport.value.newest" :to="links.session(transfer.lastImport.value.newest)" class="open" data-testid="import-open">Open the newest imported chat</RouterLink>
      </div>
    </section>
  </UiCard>
</template>

<style scoped>
.part { display: flex; flex-direction: column; gap: var(--space-3); }
.part + .part { margin-top: var(--space-5); padding-top: var(--space-4); border-top: 1px solid var(--border); }
.heading { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.pick { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.chosen { color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.result { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius-md); background: var(--surface-2); }
.summary { margin: 0; font-size: var(--text-sm); }
.problems { margin: 0; padding-left: var(--space-5); color: var(--text-dim); font-size: var(--text-xs); }
.open { color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.open:hover { text-decoration: underline; }
</style>
