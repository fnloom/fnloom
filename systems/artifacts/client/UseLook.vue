<script setup lang="ts">
/**
 * "Use a look" on an open document, deck or sheet: the templates of its kind, the one it was made from first. Picking
 * one puts its look on at once (`artifacts/apply_look`; the words stay), so it is seen on the real thing under this
 * card, which then offers to keep it, take it off again or try another.
 */
import type { ResourceUri } from '@fnloom/core';
import type { PageHost } from '@fnloom/sdk';
import { computed, onMounted, ref, shallowRef } from 'vue';
import type { CheckResult } from '../shared/index.ts';
import { kindLabel, type Library, type LookPut, type Opened } from './library.ts';
import TemplateThumb from './TemplateThumb.vue';

const props = defineProps<{ opened: Opened; version: number; library: Library; host: PageHost; draw: (id: string) => Promise<ResourceUri> }>();
const emit = defineEmits<{ changed: [check: CheckResult | undefined]; close: [] }>();
const { Banner, Button, LoadState } = props.host.components;
const templates = shallowRef<readonly Opened[]>([]);
const loading = ref(true);
const problem = ref('');
/** The template being put on, or `undo`. */
const busy = ref('');
const failed = ref('');
/** The look that is on now, and the version to go back to: the one before the first look tried. */
const put = shallowRef<{ readonly title: string; readonly look: LookPut } | undefined>(undefined);
let before = 0;
const made = props.opened.value.madeFrom?.template;
const kind = computed(() => kindLabel(props.opened.value.kind).toLowerCase());

async function load(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    const all = await props.library.templates('', props.opened.value.kind);
    templates.value = all.filter((one) => one.id !== props.opened.id).sort((a, b) => Number(b.id === made) - Number(a.id === made));
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn\'t load your templates.';
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function doing(what: string, work: () => Promise<void>): Promise<void> {
  if (busy.value !== '') { return; }
  busy.value = what;
  failed.value = '';
  try {
    await work();
  } catch (error) {
    failed.value = error instanceof Error ? error.message : 'That didn\'t work.';
  } finally {
    busy.value = '';
  }
}
const use = (template: Opened): Promise<void> => doing(template.id, async () => {
  const from = props.version;
  const look = await props.library.applyLook(props.opened.id, template.id, from);
  if (!look.ok) { failed.value = look.problem; return; }
  if (before === 0 && look.applied.length > 0) { before = from; }
  put.value = { title: template.value.title, look };
  emit('changed', look.check);
});
const undo = (): Promise<void> => doing('undo', async () => {
  const outcome = await props.library.revert(props.opened.id, before);
  if (!outcome.ok) { failed.value = outcome.problem; return; }
  before = 0;
  put.value = undefined;
  emit('changed', undefined);
  props.host.notify.ok('Taken off', `${props.opened.value.title} looks as it did.`);
});
</script>

<template>
  <section class="looks" aria-labelledby="use-look-title" data-testid="use-look">
    <header>
      <div>
        <h2 id="use-look-title">Use a look</h2>
        <p>Give this {{ kind }} the look of a template. What is in it stays as it is.</p>
      </div>
      <Button size="sm" variant="ghost" icon="x" aria-label="Close" data-testid="look-close" @click="emit('close')" />
    </header>
    <Banner v-if="failed !== ''" tone="danger" data-testid="look-problem">{{ failed }}</Banner>
    <div v-if="put" class="put" role="status" data-testid="look-put">
      <p>{{ put.look.applied.length === 0 ? `It has the look of ${put.title} already.` : `It has the look of ${put.title} now. See it below, and try another if you like.` }}</p>
      <details v-if="put.look.skipped.length > 0">
        <summary>What stayed as it was</summary>
        <ul><li v-for="line in put.look.skipped" :key="line">{{ line }}</li></ul>
      </details>
      <div class="buttons">
        <Button v-if="before > 0" size="sm" variant="secondary" icon="undo" :loading="busy === 'undo'" data-testid="look-undo" @click="undo">Take it off</Button>
        <Button size="sm" variant="primary" icon="check" :disabled="busy !== ''" data-testid="look-keep" @click="emit('close')">Keep it</Button>
      </div>
    </div>
    <LoadState
      :loading="loading" :problem="problem" :ready="!loading && problem === ''" :empty="!loading && templates.length === 0" empty-icon="palette" :empty-title="`No ${kind} templates yet`"
      empty-body="Upload a file on the Templates tab to keep its look, or save one of your own as a template." @retry="load"
    >
      <ul class="strip">
        <li v-for="item in templates" :key="item.id">
          <button type="button" class="look" :disabled="busy !== ''" :aria-busy="busy === item.id" data-testid="look-choice" :data-id="item.id" :aria-label="`Use the look of ${item.value.title}`" @click="use(item)">
            <TemplateThumb :template="item" :draw="draw" />
            <span class="name">{{ item.value.title }}</span>
            <span v-if="item.id === made" class="note">It was made from this</span>
          </button>
        </li>
      </ul>
    </LoadState>
  </section>
</template>

<style scoped>
.looks { display: grid; gap: var(--space-3); min-width: 0; margin-bottom: var(--space-4); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
header { display: flex; align-items: start; justify-content: space-between; gap: var(--space-2); }
h2 { margin: 0; font-size: var(--text-md, 1rem); }
header p, .put p { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.put { display: grid; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius-md); background: var(--surface-2); }
.put p { color: var(--text); }
summary { min-height: 1.75rem; color: var(--text-dim); font-size: var(--text-xs); line-height: 1.75rem; cursor: pointer; }
.put ul { margin: 0; padding-left: var(--space-4); color: var(--text-dim); font-size: var(--text-sm); }
.buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); }
/* one row to swipe along, so the document under it stays in sight */
.strip { display: flex; gap: var(--space-3); margin: 0; padding: 2px 2px var(--space-2); list-style: none; overflow-x: auto; }
.strip > li { flex: 0 0 min(11rem, 60vw); min-width: 0; }
.look {
  display: grid; align-content: start; width: 100%; height: 100%; padding: 0 0 var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); color: inherit; font: inherit;
  text-align: left; cursor: pointer; overflow: hidden;
}
.look:hover { border-color: var(--accent); }
.look:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.look:disabled { cursor: progress; opacity: 0.7; }
.look :deep(.thumb) { height: 7rem; }
.name, .note { padding: var(--space-2) var(--space-2) 0; overflow-wrap: anywhere; }
.name { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.note { padding-top: 0; color: var(--text-faint); font-size: var(--text-xs); }
@media (pointer: coarse) { summary { min-height: 2.75rem; line-height: 2.75rem; } }
@media (max-width: 760px) { .looks { padding: var(--space-3); } }
</style>
