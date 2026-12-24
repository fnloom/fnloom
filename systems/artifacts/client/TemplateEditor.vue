<script setup lang="ts">
/**
 * "Save as template" on an open artifact: the slots found in its source (client, items), each with its type and the
 * words the form asks with and a sample value to show, the guide the agent follows, its category and what it gives. Saving keeps them on the
 * artifact as a new version; "Stop being a template" takes them off again.
 */
import type { PageHost } from '@fnloom/sdk';
import { computed, ref, shallowRef } from 'vue';
import type { CheckResult, TemplateValue } from '../shared/index.ts';
import type { Library, Opened } from './library.ts';
import SlotRows from './SlotRows.vue';
import { draftProblem, draftsOf, openSlots, previewOf, slotsOf, startSlots, type SlotDraft } from './templates.ts';

const props = defineProps<{ opened: Opened; version: number; library: Library; host: PageHost }>();
const emit = defineEmits<{ saved: [check: CheckResult]; cancel: [] }>();
const { Input, Textarea, Select, Button, Banner } = props.host.components;
const had = props.opened.value.template;
/** The rows it opens with: its slots, the ones its source has beside them, and its sample values. */
const fresh = () => draftsOf(startSlots(props.opened.value), had?.preview);
const rows = shallowRef<readonly SlotDraft[]>(fresh());
const guide = ref(had?.guide ?? '');
const category = ref(had?.category ?? '');
const uses = ref<string>(had?.uses ?? 'both');
const USES: ReadonlyArray<{ value: TemplateValue['uses']; label: string }> = [{ value: 'both', label: 'Its content and look' }, { value: 'content', label: 'Its content' }, { value: 'look', label: 'Only its look' }];
const busy = ref(false);
const problem = ref('');
const wrong = computed(() => draftProblem(rows.value));
/** The {{…}} in the source that aren't slots here (taken out by the person). */
const open = computed(() => openSlots(props.opened.value, rows.value));

async function save(template: TemplateValue | null): Promise<void> {
  if (busy.value) { return; }
  busy.value = true;
  problem.value = '';
  try {
    const saved = await props.library.setTemplate(props.opened.id, template, props.version);
    if (!saved.ok) { problem.value = saved.problem; return; }
    props.host.notify.ok(template === null ? 'No longer a template' : 'Saved as a template', props.opened.value.title);
    emit('saved', saved.check);
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn\'t save the template.';
  } finally {
    busy.value = false;
  }
}
function keep(): void {
  // {} takes the samples off; leaving them out would keep the ones there are
  const preview = previewOf(rows.value, had?.preview) ?? (had?.preview === undefined ? undefined : {});
  void save({
    uses: USES.find((one) => one.value === uses.value)?.value ?? 'both', slots: slotsOf(rows.value), guide: guide.value.trim(), category: category.value.trim().toLowerCase(),
    ...(preview === undefined ? {} : { preview }),
  });
}
</script>

<template>
  <section class="editor" aria-label="Template" data-testid="template-editor">
    <header>
      <h2>{{ had === undefined ? 'Save as template' : 'Template settings' }}</h2>
      <p>New artifacts are made from it. In the source, write <code v-pre>{{client}}</code> where a value goes, and <code v-pre>{{#each items}}…{{/each}}</code> around what repeats. A sample is what the template shows until someone fills it in.</p>
    </header>
    <div class="group">
      <h3>Slots</h3>
      <SlotRows v-if="rows.length > 0" :rows="rows" @change="rows = $event" />
      <p v-else class="none" data-testid="template-no-slots">None. Without slots it is copied, and the agent writes it by the guide below.</p>
      <p v-if="open.length > 0" class="none" data-testid="template-open-slots">
        Left as written, not filled: {{ open.join(', ') }}.
        <Button size="sm" variant="ghost" @click="rows = fresh()">Put them back</Button>
      </p>
      <p v-if="wrong !== ''" class="wrong" role="alert">{{ wrong }}</p>
    </div>
    <Textarea v-model="guide" label="Guide" hint="How to fill or extend it; the agent follows it." :rows="3" placeholder="Keep it to one page. Thank the client by name at the end." data-testid="template-guide" />
    <div class="pair">
      <Input v-model="category" label="Category" placeholder="invoice" data-testid="template-category" />
      <Select v-model="uses" label="What it gives" :options="USES" />
    </div>
    <!-- by the button that was pressed: the slots above can be longer than the screen -->
    <Banner v-if="problem !== ''" tone="danger" data-testid="template-save-problem">{{ problem }}</Banner>
    <div class="buttons">
      <Button v-if="had !== undefined" variant="ghost" :disabled="busy" data-testid="template-stop" @click="save(null)">Stop being a template</Button>
      <span class="spacer" />
      <Button variant="ghost" @click="emit('cancel')">Cancel</Button>
      <Button variant="primary" icon="check" :loading="busy" :disabled="wrong !== ''" data-testid="template-save" @click="keep">Save</Button>
    </div>
  </section>
</template>

<style scoped>
.editor { display: grid; gap: var(--space-4); margin-bottom: var(--space-4); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
header { display: grid; gap: var(--space-1); }
h2, h3 { margin: 0; font-size: var(--text-md, 1rem); }
h3 { font-size: var(--text-sm); }
header p, .none { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
code { font: 0.92em var(--font-mono, monospace); }
.group { display: grid; gap: var(--space-2); min-width: 0; }
.wrong { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: var(--space-3); }
.buttons { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.spacer { flex: 1; }
@media (max-width: 760px) { .editor { padding: var(--space-3); } }
</style>
