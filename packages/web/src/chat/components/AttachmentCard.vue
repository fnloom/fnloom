<script setup lang="ts">
/**
 * A typed attachment a fn added to an answer: drawn by its system's attachment renderer (the fs diff view); when it has
 * none and its data is a result table (a query's rows), by the result view with the hub's visuals (`hub/visuals`, which
 * every system contributes to); when its data is a change (`before` and `after` texts), as a plain diff the chat draws
 * itself; else as its title and a short look at its data.
 *
 * Every card collapses from its header (the title or the chevron). How it starts comes from the thread (`CARD_FOLDS`):
 * the person's last choice for its kind, kept for them across chats and devices, and for a diff the chat settings'
 * "Show diffs" (open, collapsed, or summary only: one line with no card around it).
 *
 * A change's header is the only place its file is named: what was done and the file's path in its root (the start of a
 * long path gives way, so the file's name always shows; the full path is its tooltip), how many lines were added and
 * removed, and, for an fs change, "Open in files" (the fs Files page at the file on the machine the run used, with
 * the changed lines marked). The diff under it is just the lines.
 */
import { HUB_VISUALS, QualifiedName, ResultTable, type Json, type RunId } from '@fnloom/core';
import { computed, inject, ref } from 'vue';
import { UiIcon } from '../../ui/index.ts';
import ResultBlock from '../../components/results/ResultBlock.vue';
import { fnLabel } from '../logic/labels.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { changeData, changedLines, changeTitle, plainDiff, plainStats } from '../logic/plain-diff.ts';
import { attachmentKind, CARD_FOLDS, type CardFoldState, type FoldCard } from '../state/card-folds.ts';
import OpenInFiles from './OpenInFiles.vue';
import PlainDiff from './PlainDiff.vue';
import RendererHost from './RendererHost.vue';
import type { RenderView } from './types.ts';

const props = withDefaults(defineProps<{
  title: string;
  attachment: QualifiedName;
  data: Json;
  view?: RenderView<'attachment'> | undefined;
  /** Where a result view keeps the visual the person picked (the message part's key). */
  viewKey?: string;
  /** The run that attached it: its call row and this card open and close together. */
  run?: RunId | undefined;
}>(), { view: undefined, viewKey: '', run: undefined });

const folds = inject(CARD_FOLDS, undefined);
/** Its own state when no thread gives one. */
const ownFold = ref<CardFoldState>('open');
const card = computed((): FoldCard => ({ key: props.run ?? `card:${props.viewKey}`, kind: attachmentKind(props.attachment, props.data) }));
const fold = computed(() => folds?.foldOf(card.value) ?? ownFold.value);
function toggle(): void {
  const collapsed = fold.value === 'open';
  if (folds === undefined) { ownFold.value = collapsed ? 'collapsed' : 'open'; } else { folds.toggle(card.value, collapsed); }
}

const open = ref(false);
const peek = computed(() => JSON.stringify(props.data, null, 2));
const table = computed(() => { const parsed = ResultTable.safeParse(props.data); return parsed.success ? parsed.data : undefined; });
const changed = computed(() => changeData(props.data));
const change = computed(() => (props.view === undefined && table.value === undefined ? changed.value : undefined));
/** A change's counts, for its header and summary line. */
const stats = computed(() => (changed.value === undefined || table.value !== undefined ? undefined : plainStats(plainDiff(changed.value.before, changed.value.after))));
/** A change's title as what was done and the file, so the file's name can stay in view while a long path gives way. */
const named = computed(() => (stats.value === undefined ? undefined : changeTitle(props.title, changed.value?.path)));
/** The fs diff's file, to open in the Files page on the machine its run used. */
const stores = useStoresIfAny();
const spot = computed(() => {
  const change = changed.value;
  if (props.attachment !== FS_DIFF || change?.path === undefined) { return undefined; }
  const session = stores?.chat.current.value;
  const instance = props.run === undefined || session === undefined ? undefined : stores?.chat.thread(session).runs.value.get(props.run)?.instance;
  return { path: change.path, instance, lines: changedLines(change.before, change.after) };
});
const registry = QualifiedName.parse(HUB_VISUALS);
/** The fs system's diff attachment (an edit's or a write's change). */
const FS_DIFF = 'fs/diff';
const bodyId = computed(() => `attachment-body-${props.viewKey || props.title}`.replace(/[^\w-]/g, '-'));
</script>

<template>
  <button
    v-if="fold === 'summary'" type="button" class="summary touch-target" data-testid="attachment-summary" :data-attachment="attachment"
    :aria-label="`${title}: show the change`" @click="toggle"
  >
    <UiIcon name="file" :size="14" />
    <span class="title">{{ title }}</span>
    <span v-if="stats" class="stats"><span class="plus">+{{ stats.added }}</span> <span class="minus">−{{ stats.removed }}</span></span>
    <UiIcon class="chevron" name="chevron-right" :size="14" />
  </button>
  <section v-else class="attachment" :class="{ folded: fold === 'collapsed' }" data-testid="attachment" :data-attachment="attachment" :data-fold="fold">
    <div class="head-row">
      <button type="button" class="head touch-target" :aria-expanded="fold === 'open' ? 'true' : 'false'" :aria-controls="bodyId" :aria-label="named ? `${title}: ${fold === 'open' ? 'hide' : 'show'} the change` : undefined" data-testid="attachment-toggle" @click="toggle">
        <UiIcon :name="named ? 'file' : 'sparkles'" :size="14" />
        <span v-if="named" class="title change" :title="changed?.path ?? title" data-testid="attachment-title">
          <span v-if="named.verb" class="verb">{{ named.verb }}</span><span class="path"><bdi>{{ named.file }}</bdi></span>
        </span>
        <span v-else class="title">{{ title }}</span>
        <span v-if="stats" class="stats" data-testid="attachment-stats"><span class="plus">+{{ stats.added }}</span> <span class="minus">−{{ stats.removed }}</span></span>
        <span v-else class="kind">{{ fnLabel(attachment) }}</span>
        <UiIcon class="chevron" :name="fold === 'open' ? 'chevron-down' : 'chevron-right'" :size="14" />
      </button>
      <OpenInFiles v-if="spot" :path="spot.path" :instance="spot.instance" :lines="spot.lines" shrink />
    </div>
    <div v-if="fold === 'open'" :id="bodyId" class="body">
      <RendererHost v-if="view" :view="view" :label="title" @inspect="open = true" />
      <ResultBlock v-else-if="table" :table="table" :title="title" :registry="registry" :view-key="viewKey" />
      <PlainDiff v-else-if="change" :change="change" />
      <template v-else>
        <pre class="peek" :class="{ open }">{{ peek }}</pre>
        <button v-if="peek.split('\n').length > 6" type="button" class="toggle" @click="open = !open">{{ open ? 'Show less' : 'Show all' }}</button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.attachment { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-1) var(--space-3) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.attachment.folded { padding-bottom: var(--space-1); }
.head-row { display: flex; align-items: center; gap: var(--space-2); min-width: 0; margin: 0 calc(-1 * var(--space-2)); }
.head {
  display: flex; flex: 1; align-items: center; gap: var(--space-2); min-width: 0; padding: var(--space-1) var(--space-2);
  border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-dim); font: inherit; text-align: left; cursor: pointer;
}
.head:hover { background: var(--surface-2); }
.head:focus-visible { outline: none; box-shadow: var(--ring); }
.title { flex: 1; min-width: 0; color: var(--text); font-weight: var(--weight-medium); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kind { flex: none; color: var(--text-faint); font-size: var(--text-xs); }
.stats { flex: none; display: inline-flex; gap: var(--space-1); font: var(--text-xs)/1 var(--mono); }
.change { display: flex; gap: 0.35em; }
.verb { flex: none; color: var(--text-dim); font-weight: normal; }
/* a long path gives way at its start, so the file's name stays in view */
.path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.plus { color: var(--ok); }
.minus { color: var(--danger); }
.chevron { flex: none; color: var(--text-faint); }
.body { display: grid; gap: var(--space-2); min-width: 0; }
.peek { margin: 0; max-height: 7.5em; overflow: hidden; padding: var(--space-2); border-radius: var(--radius-sm); background: var(--code-bg); font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.peek.open { max-height: 320px; overflow: auto; }
.toggle { justify-self: start; padding: 0; border: 0; background: transparent; color: var(--accent); font-size: var(--text-sm); }
.summary {
  display: flex; align-items: center; gap: var(--space-2); justify-self: start; max-width: 100%; min-width: 0; padding: 2px var(--space-2);
  border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-dim); font: inherit; font-size: var(--text-sm); text-align: left; cursor: pointer;
}
.summary:hover { background: var(--surface-2); color: var(--text); }
.summary:focus-visible { outline: none; box-shadow: var(--ring); }
.summary .title { flex: 0 1 auto; color: inherit; font-weight: normal; }
</style>
