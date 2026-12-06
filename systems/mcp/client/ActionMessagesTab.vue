<script setup lang="ts">
/**
 * One MCP server's Messages tab: each of its actions with the status messages it shows (running, trying again, done,
 * failed; for one call and for several), as the model wrote them or an admin edited them. A form with no message uses
 * the generic words. Dropped messages (one that named a field the action does not have, or did not parse) are listed
 * with why. An admin edits them (each checked; nothing is saved while one fails), resets edits to what the model
 * wrote, or has the model write them again (which replaces the edits). Each action says which words are in use.
 */
import type { ActionTemplateProblem, ActionTemplatesView, QualifiedName } from '@fnloom/core';
import { usePageHost, useParts } from '@fnloom/sdk/client-ui';
import { computed, onMounted, ref } from 'vue';
import { actionDraft, actionLook, draftTemplates, FORM_WORDS, formText, PHASE_WORDS, PHASES, problemsByForm, wordsInUse, type ActionDraft, type FormKey } from './messages.ts';
import type { McpServersStore } from './state.ts';

const props = defineProps<{ store: McpServersStore }>();
const host = usePageHost();
const { Card, Badge, Button, Banner, Input, LoadState } = useParts();

const actions = computed(() => props.store.actions.value.value ?? []);
const on = computed(() => props.store.messages.value.value?.value);
onMounted(() => { if (props.store.messages.value.value === undefined) { void props.store.loadMessages(true); } });

const editing = ref<QualifiedName | undefined>(undefined);
const draft = ref<ActionDraft | undefined>(undefined);
const problems = ref<Partial<Record<FormKey, string>>>({});
const FORMS = ['one', 'many'] as const;

function edit(view: ActionTemplatesView): void {
  editing.value = view.fn;
  draft.value = actionDraft(view);
  problems.value = {};
}

function cancel(): void {
  editing.value = undefined;
  draft.value = undefined;
  problems.value = {};
}

async function save(view: ActionTemplatesView): Promise<void> {
  if (draft.value === undefined) { return; }
  const result = await props.store.editAction(view.fn, draftTemplates(draft.value));
  problems.value = problemsByForm(result.problems);
  if (result.ok) { cancel(); host.notify.ok(`Saved the messages of ${view.action}`); }
}

async function reset(view: ActionTemplatesView): Promise<void> {
  if (await props.store.resetAction(view.fn)) { host.notify.ok(`${view.action} uses the model's messages again`); }
}

async function rewrite(view: ActionTemplatesView): Promise<void> {
  if (await props.store.rewriteAction(view.fn)) { host.notify.ok(`Wrote the messages of ${view.action} again`); }
}

const droppedText = (problem: ActionTemplateProblem): string => `${PHASE_WORDS[problem.phase]}, ${FORM_WORDS[problem.form].toLowerCase()}: “${problem.template}” — ${problem.problem}`;
const fieldsText = (view: ActionTemplatesView): string => (view.fields.length === 0 ? 'It takes no input fields.' : `Fields: ${view.fields.map((field) => `{args.${field}}`).join(', ')}.`);
</script>

<template>
  <div class="tab" data-testid="server-messages">
    <component :is="Banner" v-if="on && !on.templates && !on.live" tone="neutral" data-testid="messages-off">
      Action messages are off, so its actions show generic messages. Turn them on on the MCP servers page.
    </component>
    <component :is="Banner" v-else-if="on && !on.templates" tone="neutral">
      Messages written once per action are off; the ones below are kept for when they are on again.
    </component>
    <component :is="Banner" v-if="store.changingAction.problem.value" tone="danger">{{ store.changingAction.problem.value }}</component>
    <component
      :is="LoadState" :loading="store.actions.loading.value" :problem="store.actions.problem.value" :ready="store.actions.value.value !== undefined" :empty="actions.length === 0"
      empty-icon="sparkles" empty-title="No actions" empty-body="It has not listed any actions yet."
    >
      <div class="actions">
        <component :is="Card" v-for="view in actions" :key="view.fn" compact :data-testid="`action-${view.action}`">
          <div class="head">
            <code class="name">{{ view.action }}</code>
            <component :is="Badge" :tone="actionLook(view).tone">{{ actionLook(view).word }}</component>
            <span v-if="view.record?.model" class="dim">by {{ view.record.model }}</span>
            <span class="grow" />
            <template v-if="editing !== view.fn">
              <component :is="Button" size="sm" variant="ghost" icon="edit" :data-testid="`action-edit-${view.action}`" @click="edit(view)">Edit</component>
              <component :is="Button" v-if="view.record?.edited" size="sm" variant="ghost" icon="undo" :loading="store.changingAction.busy.value" @click="reset(view)">Reset</component>
              <component :is="Button" size="sm" variant="ghost" icon="sparkles" :loading="store.changingAction.busy.value" :title="view.record?.edited ? 'Replaces the edited messages with new ones from the model' : undefined" :data-testid="`action-rewrite-${view.action}`" @click="rewrite(view)">Write again</component>
            </template>
          </div>
          <p class="dim in-use" :data-testid="`action-in-use-${view.action}`">{{ wordsInUse(view) }}</p>
          <p v-if="view.record?.problem" class="problem">The model could not write them: {{ view.record.problem }}</p>

          <form v-if="editing === view.fn && draft" class="editor" novalidate @submit.prevent="save(view)">
            <p class="dim">{{ fieldsText(view) }} {fn} is the action's name; {n} is how many calls (several only). Add words to use when a field is not given after a bar: {args.field|words}. Leave a message empty for the generic words.</p>
            <div v-for="phase in PHASES" :key="phase" class="pair">
              <component
                :is="Input" v-for="form in FORMS" :key="form" v-model="draft[`${phase}.${form}`]" :label="`${PHASE_WORDS[phase]} — ${FORM_WORDS[form].toLowerCase()}`"
                :error="problems[`${phase}.${form}`] ?? ''" :data-testid="`action-field-${phase}-${form}`"
              />
            </div>
            <div class="save">
              <component :is="Button" variant="ghost" @click="cancel">Cancel</component>
              <component :is="Button" type="submit" variant="primary" :loading="store.changingAction.busy.value" data-testid="action-save">Save</component>
            </div>
          </form>

          <dl v-else class="grid">
            <template v-for="phase in PHASES" :key="phase">
              <dt>{{ PHASE_WORDS[phase] }}</dt>
              <dd>
                <span v-for="form in FORMS" :key="form" class="form">
                  <span class="label">{{ FORM_WORDS[form] }}</span>
                  <span v-if="formText(view, phase, form)" class="text" :data-testid="`action-text-${view.action}-${phase}-${form}`">{{ formText(view, phase, form) }}</span>
                  <span v-else class="generic">Generic words</span>
                </span>
              </dd>
            </template>
          </dl>
          <details v-if="(view.record?.dropped.length ?? 0) > 0" class="dropped">
            <summary>{{ view.record?.dropped.length === 1 ? 'One message was dropped' : `${view.record?.dropped.length} messages were dropped` }}</summary>
            <ul><li v-for="problem in view.record?.dropped" :key="`${problem.phase}.${problem.form}`">{{ droppedText(problem) }}</li></ul>
          </details>
        </component>
      </div>
    </component>
  </div>
</template>

<style scoped>
.tab, .actions { display: grid; gap: var(--space-3); min-width: 0; }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.name { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.grow { flex: 1; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.in-use { margin-top: var(--space-2); }
.problem { margin: var(--space-2) 0 0; color: var(--danger); font-size: var(--text-sm); }
.grid { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: var(--space-3) 0 0; }
.grid dt { color: var(--text-dim); font-size: var(--text-sm); }
.grid dd { display: grid; gap: var(--space-1); margin: 0; }
.form { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: var(--space-2); font-size: var(--text-sm); }
.label { color: var(--text-faint); }
.text { overflow-wrap: anywhere; }
.generic { color: var(--text-faint); font-style: italic; }
.editor { display: grid; gap: var(--space-3); margin-top: var(--space-3); }
.pair { display: grid; gap: var(--space-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); }
.save { display: flex; justify-content: flex-end; gap: var(--space-2); }
.dropped { margin-top: var(--space-3); font-size: var(--text-sm); color: var(--text-dim); }
.dropped ul { margin: var(--space-2) 0 0; padding-left: var(--space-4); }
@media (max-width: 479.98px) {
  .grid { grid-template-columns: minmax(0, 1fr); }
  .form { grid-template-columns: minmax(0, 1fr); }
}
</style>
