<script setup lang="ts">
/**
 * An artifact a run made or changed, drawn under its run in the chat: its title, kind and version, its check (no
 * problems, or the first ones with their lines), a short live preview (a document's start as its exports look, a
 * diagram), and Open (the
 * artifact on the Artifacts page, with its editor) and downloads (the file is made by `artifacts/export` as the
 * person's run, then opened where it downloads). An import's card also says what the file kept and lost, and offers to
 * have it tidied. The run's result is everything it shows; nothing is read again.
 */
import { APP_COMPONENTS, CHAT_HOST, type SystemClient } from '@fnloom/sdk';
import { computed, inject, provide, ref } from 'vue';
import { z } from 'zod';
import type { ArtifactViewValue, ArtifactsContract, CheckResult, ExportFormat } from '../shared/index.ts';
import ArtifactPreview from './ArtifactPreview.vue';
import { DOCUMENT_READER } from './document-frame.ts';
import ImportNext from './ImportNext.vue';
import ImportReport from './ImportReport.vue';
import { canTidy, type ReportView, type WaitingView } from './importing.ts';
import { checkLine, documentReader, downloadsOf, kindLabel, libraryHref } from './library.ts';

const props = defineProps<{
  artifact: ArtifactViewValue;
  check: CheckResult;
  /** The source the run wrote, when its args carried it whole (create, rewrite). */
  source?: string | undefined;
  /** What an import kept and left out. */
  report?: ReportView | undefined;
  /** Model work on it that waits for the person's OK. */
  waiting?: WaitingView | undefined;
  /** The file it was imported from. */
  file?: string | undefined;
  system: SystemClient<ArtifactsContract['defs']>;
}>();

/** What an export gives that the card reads. */
const Exported = z.object({ uri: z.string() });

const chat = inject(CHAT_HOST, undefined);
const parts = inject(APP_COMPONENTS, undefined);
// in a chat that reads quietly, the hub writes the document; elsewhere it is the app's own Markdown
if (chat?.read !== undefined) { provide(DOCUMENT_READER, documentReader(chat.read)); }
const artifact = computed(() => props.artifact);
const check = computed(() => props.check);
const source = computed(() => props.source);
const showing = ref(true);
const busy = ref<ExportFormat | ''>('');
const problem = ref('');

function open(): void { chat?.navigate(libraryHref(artifact.value.id)); }

/** Ask the chat's agent to tidy an imported document. */
async function tidy(): Promise<void> {
  problem.value = '';
  const asked = await chat?.ask(`Tidy the structure of "${artifact.value.title}" (artifact ${artifact.value.id}) without changing its words.`, true);
  if (asked !== true) { problem.value = 'The agent couldn\'t be asked. Ask it in the chat to tidy this document.'; }
}

async function download(format: ExportFormat): Promise<void> {
  if (chat === undefined || busy.value !== '') { return; }
  busy.value = format;
  problem.value = '';
  try {
    const run = await props.system.run.export({ id: artifact.value.id, format });
    const outcome = await chat.settled(run);
    if (!outcome.ok) { problem.value = outcome.problem; return; }
    const exported = Exported.safeParse(outcome.output);
    if (exported.success) { chat.navigate(`/resources?uri=${encodeURIComponent(exported.data.uri)}`); }
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'The file could not be made.';
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <article class="card" data-testid="artifact-card" :data-id="artifact.id">
    <header class="head">
      <div class="words">
        <h3 class="title">
          {{ artifact.title }}
          <component :is="parts.Badge" v-if="parts" tone="neutral">{{ kindLabel(artifact.kind) }}</component>
          <span class="version">version {{ artifact.version }}</span>
        </h3>
        <p v-if="artifact.about !== ''" class="about">{{ artifact.about }}</p>
        <p class="check" :class="{ bad: check.errors > 0, warn: check.errors === 0 && check.warnings > 0 }" data-testid="artifact-check">{{ checkLine(check) }}</p>
        <ul v-if="check.problems.length > 0" class="problems">
          <li v-for="(item, index) in check.problems.slice(0, 3)" :key="index" :class="item.severity">
            <span v-if="item.line !== undefined">Line {{ item.line }}: </span>{{ item.message }}
          </li>
        </ul>
      </div>
      <div v-if="parts" class="buttons">
        <component :is="parts.Button" v-if="source !== undefined" size="sm" variant="ghost" :icon="showing ? 'eye-off' : 'eye'" data-testid="artifact-card-toggle" @click="showing = !showing">{{ showing ? 'Hide' : 'Preview' }}</component>
        <component :is="parts.Button" v-if="chat" size="sm" variant="secondary" icon="edit" data-testid="artifact-card-open" @click="open">Open</component>
        <template v-if="chat">
          <component
            :is="parts.Button" v-for="choice in downloadsOf(artifact.kind, artifact.template !== undefined).slice(0, 2)" :key="choice.format"
            size="sm" variant="ghost" icon="download" :loading="busy === choice.format" :disabled="busy !== '' && busy !== choice.format"
            :data-testid="`artifact-card-${choice.format}`" @click="download(choice.format)"
          >
            {{ choice.label }}
          </component>
        </template>
      </div>
    </header>
    <p v-if="problem !== ''" class="failed" role="alert">{{ problem }}</p>
    <ImportReport v-if="report !== undefined" :report="report" />
    <ImportNext
      v-if="chat && parts && (waiting !== undefined || (report !== undefined && canTidy(artifact.kind, file ?? '', report)))" :waiting="waiting" :components="parts"
      @look="waiting && chat.navigate(`/run/${waiting.run}`)" @tidy="tidy"
    />
    <div v-if="showing && source !== undefined" class="frame">
      <ArtifactPreview :id="artifact.id" :kind="artifact.kind" :source="source" compact />
    </div>
  </article>
</template>

<style scoped>
.card { display: grid; gap: var(--space-2); min-width: 0; }
.head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.words { display: grid; flex: 1 1 16rem; gap: 2px; min-width: 0; }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.version { color: var(--text-faint); font-size: var(--text-xs); font-weight: var(--weight-normal, 400); }
.about { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.check { margin: 0; color: var(--ok, var(--text-dim)); font-size: var(--text-xs); }
.check.warn { color: var(--warn, var(--text-dim)); }
.check.bad { color: var(--danger); }
.problems { margin: 0; padding-left: var(--space-4); font-size: var(--text-xs); color: var(--text-dim); }
.problems .error { color: var(--danger); }
.buttons { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
.failed { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.frame {
  max-height: 22rem; overflow: auto; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md);
  background: var(--surface);
}
</style>
