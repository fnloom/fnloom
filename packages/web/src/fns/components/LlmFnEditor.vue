<script setup lang="ts">
/**
 * The llm fn page's editor: one saved llm fn (a `hub/llm` fn a person makes), new or opened to change. Its name,
 * description and usage (for callers); its args (an object, `GinTypeEditor`) and its answer (text, or a type of its
 * own); its prompt, with each arg's `{{args.x}}` one tap away and offered as it is typed, checked live against the args
 * (`promptProblems`: a placeholder that reads no arg is a problem, an arg the prompt never reads a warning); the fns it
 * may call (found by the hub's fn search); its model (the chat's, a category's, or one pinned model, with models zero
 * data retention rules out shown disabled); its step, spend and time limits; sample args (kept as its example when
 * asked); and who else may use it. Try asks the hub for a dry run (the prompt rendered with the sample args, the fns it
 * would get and whether each can be used now, the model, problems and warnings; no model is called). Save sends the
 * spec (an edit saves over it, `replace`), and shows every problem the hub refuses it with, or that sharing waits for an
 * approval. Run with these args runs the saved fn and shows its transcript live. Read-only (`editable` false) shows it
 * all, unchangeable, with Try and Run still there.
 */
import { declaredArgs, LLM_FN_DEFAULT_ITERATIONS, promptProblems, QualifiedName, type Json, type LlmFnSpec, type LlmFnTry, type ModelCategoryView, type RunId } from '@fnloom/core';
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { links } from '../../app/routes.ts';
import ModelPicker from '../../chat/components/ModelPicker.vue';
import { deprecatedText } from '../../chat/logic/models.ts';
import RunTranscriptPane from '../../chat/components/RunTranscriptPane.vue';
import { usePickerSources } from '../../components/pickers/sources.ts';
import GinTypeEditor from '../../gin/GinTypeEditor.vue';
import GinTypeView from '../../gin/GinTypeView.vue';
import GinValueView from '../../gin/GinValueView.vue';
import { useStores } from '../../state/stores.ts';
import {
  UiBadge, UiBanner, UiButton, UiCard, UiField, UiInput, UiPicker, UiSegmented, UiSelect, UiSwitch, UiTextarea, UiVisibility, type SegmentOption, type SelectOption,
} from '../../ui/index.ts';
import {
  blankDraft, completionAt, draftOf, draftProblems, insertPlaceholder, placeholderOf, specOf, type AnswerMode, type Completion, type LlmFnDraft, type ModelMode,
} from '../logic/llm-fn.ts';
import FnPill from './FnPill.vue';

const props = withDefaults(defineProps<{
  /** The saved llm fn opened to change; absent for a new one. */
  initial?: LlmFnSpec | undefined;
  /** Whether this person may change it (its owner or an admin). */
  editable?: boolean;
}>(), { initial: undefined, editable: true });
const emit = defineEmits<{ saved: [fn: QualifiedName, created: boolean] }>();

const { llmFns, chat, toasts } = useStores();
const people = usePickerSources().people();
const fnSource = llmFns.fnSource();

const draft = shallowRef<LlmFnDraft>(props.initial === undefined ? blankDraft() : draftOf(props.initial));
const editing = computed(() => props.initial !== undefined);
const readonly = computed(() => !props.editable);
/** Keep the sample args as its example when it is saved. */
const keepExample = ref(props.initial?.examples?.[0] !== undefined);
watch(() => props.initial, (spec) => {
  draft.value = spec === undefined ? blankDraft() : draftOf(spec);
  keepExample.value = spec?.examples?.[0] !== undefined;
});

/** Change one field of the draft. */
function set<K extends keyof LlmFnDraft>(key: K, value: LlmFnDraft[K]): void {
  const next: LlmFnDraft = { ...draft.value };
  Reflect.set(next, key, value);
  draft.value = next;
}

/** Problems the args or answer type has now (it isn't emitted while it has them). */
const argsProblems = ref<readonly string[]>([]);
const returnsProblems = ref<readonly string[]>([]);

// the prompt: chips for each arg, completion as `{{` is typed, and the live placeholder check
const prompt = ref<HTMLTextAreaElement | null>(null);
const args = computed(() => declaredArgs(draft.value.args));
const check = computed(() => promptProblems(draft.value.instructions, draft.value.args));
const caret = ref(0);
const completion = computed<Completion | undefined>(() => (readonly.value ? undefined : completionAt(draft.value.instructions, caret.value, draft.value.args)));

function track(): void {
  caret.value = prompt.value?.selectionStart ?? draft.value.instructions.length;
}
function onPrompt(event: Event): void {
  if (event.target instanceof HTMLTextAreaElement) { set('instructions', event.target.value); }
  track();
}
/** Put an arg's placeholder in at the caret (or over what `completion` replaces). */
async function insert(arg: string, over?: Completion): Promise<void> {
  const el = prompt.value;
  const start = over?.from ?? el?.selectionStart ?? draft.value.instructions.length;
  const end = over?.to ?? el?.selectionEnd ?? start;
  const next = insertPlaceholder(draft.value.instructions, start, end, arg);
  set('instructions', next.text);
  caret.value = next.caret;
  await nextTick();
  el?.focus();
  el?.setSelectionRange(next.caret, next.caret);
}

const ANSWERS: readonly SegmentOption<AnswerMode>[] = [{ value: 'text', label: 'Text' }, { value: 'structured', label: 'Structured' }];
const MODEL_MODES: readonly SegmentOption<ModelMode>[] = [{ value: 'default', label: "The chat's model" }, { value: 'category', label: 'A category' }, { value: 'model', label: 'One model' }];

// the model: the chat's models (with zero data retention's blocks) for a pinned one; a category picked from the ones
// everyone may list (`modelCategoryList`: names, what each is for and its models), typed only when they can't be read
const models = computed(() => chat.capabilities.value.value?.models ?? []);
const pickingModel = ref(false);
const categories = shallowRef<readonly ModelCategoryView[] | undefined>(undefined);
const categoryOptions = computed<readonly SelectOption<string>[]>(() => {
  const listed = categories.value ?? [];
  const current = draft.value.category;
  return [
    { value: '', label: 'Pick a category', disabled: true },
    ...listed.map((c) => ({ value: c.name, label: c.description === '' ? c.name : `${c.name} · ${c.description}` })),
    // a saved fn's category that is gone stays shown, so it isn't changed by opening it
    ...(current !== '' && !listed.some((c) => c.name === current) ? [{ value: current, label: `${current} (no such category now)` }] : []),
  ];
});
const modelName = (id: string): string => models.value.find((m) => m.id === id)?.name ?? id;
/** The picked category's models, in the order they are tried. */
const categoryModels = computed(() => categories.value?.find((c) => c.name === draft.value.category)?.models ?? []);
const pickedModel = computed(() => models.value.find((m) => m.id === draft.value.model));
onMounted(() => {
  if (chat.capabilities.value.value === undefined) { void chat.prepareRenderers(); }
  void llmFns.categories().then((listed) => { categories.value = listed; });
});
function pickModel(pick: string): void {
  if (pick.startsWith('model:')) { set('model', pick.slice('model:'.length)); }
  pickingModel.value = false;
}

/** What the form says is wrong before the hub is asked. */
const formProblems = computed(() => draftProblems(draft.value));
const typeProblems = computed(() => [...argsProblems.value.map((p) => `Args: ${p}`), ...(draft.value.answer === 'structured' ? returnsProblems.value.map((p) => `Answer: ${p}`) : [])]);
const spec = computed(() => specOf({ ...draft.value, example: keepExample.value ? draft.value.example : undefined }, editing.value));

// Try
const tried = shallowRef<LlmFnTry | undefined>(undefined);
const tryProblem = ref('');
const trying = ref(false);
async function tryIt(): Promise<void> {
  trying.value = true;
  tryProblem.value = '';
  const { name, description, ...rest } = specOf(draft.value, false);
  const answer = await llmFns.tryIt({
    ...rest, ...(name === '' ? {} : { name }), ...(description === '' ? {} : { description }),
    fns: [...draft.value.fns], ...(draft.value.example === undefined ? {} : { sample: draft.value.example }),
  });
  trying.value = false;
  if (answer.ok) { tried.value = answer.value; } else { tried.value = undefined; tryProblem.value = answer.problem; }
}

// Save
const saving = ref(false);
const saveProblems = ref<readonly string[]>([]);
/** What the hub allowed but said to look at (an arg the prompt never reads). */
const saveWarnings = ref<readonly string[]>([]);
const waiting = ref('');
const savedFn = ref<QualifiedName | undefined>(props.initial === undefined ? undefined : QualifiedName.parse(`hub/${props.initial.name}`));
watch(() => props.initial, (initial) => { savedFn.value = initial === undefined ? undefined : QualifiedName.parse(`hub/${initial.name}`); });
async function save(): Promise<void> {
  saveProblems.value = [];
  saveWarnings.value = [];
  waiting.value = '';
  const local = [...formProblems.value, ...typeProblems.value, ...check.value.problems];
  if (local.length > 0) { saveProblems.value = local; return; }
  saving.value = true;
  const answer = await llmFns.save(spec.value);
  saving.value = false;
  if (!answer.ok) { saveProblems.value = answer.problems; return; }
  if ('waiting' in answer) { waiting.value = answer.waiting.message; return; }
  savedFn.value = answer.saved.fn;
  toasts.ok(answer.saved.created ? `Saved ${answer.saved.fn}` : `Saved ${answer.saved.fn}, version ${answer.saved.version}`);
  saveWarnings.value = answer.saved.warnings;
  emit('saved', answer.saved.fn, answer.saved.created);
}

// Run with these args
const runId = ref<RunId | undefined>(undefined);
const runProblem = ref('');
const running = ref(false);
async function run(): Promise<void> {
  const fn = savedFn.value;
  if (fn === undefined) { return; }
  running.value = true;
  runProblem.value = '';
  const answer = await llmFns.run(fn, draft.value.example ?? {});
  running.value = false;
  if (answer.ok) { runId.value = answer.value.run; } else { runProblem.value = answer.problem; }
}

/** The sample args: rendered into the prompt by Try, the args of Run, and its example when kept. */
const example = computed<Json | undefined>(() => draft.value.example);
</script>

<template>
  <div class="llm-fn-editor" :class="{ readonly }" data-testid="llm-fn-editor">
    <UiBanner v-if="readonly" tone="neutral" icon="info" data-testid="llm-fn-readonly">Only its owner or an admin can change this llm fn. You can still try it and run it.</UiBanner>
    <fieldset class="form" :disabled="readonly">
      <UiCard title="About it">
        <div class="grid">
          <UiInput
            :model-value="draft.name" label="Name" placeholder="triage_ticket" :disabled="editing" :hint="editing ? 'Its name stays; save a new one to rename it.' : 'snake_case: it becomes hub/<name>.'"
            data-testid="llm-fn-name" @update:model-value="set('name', $event)"
          />
          <UiInput :model-value="draft.description" label="What it does" placeholder="Sort a support ticket into a queue." data-testid="llm-fn-description" @update:model-value="set('description', $event)" />
        </div>
        <UiTextarea
          :model-value="draft.usage" label="For callers" placeholder="When to use it and what it gives back." :rows="2"
          hint="What a chat (or another fn) reads before calling it." data-testid="llm-fn-usage" @update:model-value="set('usage', $event)"
        />
      </UiCard>

      <UiCard title="Args" subtitle="What it is asked with; the prompt reads each as {{args.name}}.">
        <GinTypeEditor
          :model-value="draft.args" label="Args" object-root :readonly="readonly" data-testid="llm-fn-args"
          @update:model-value="set('args', $event)" @problems="argsProblems = $event"
        />
      </UiCard>

      <UiCard title="Prompt">
        <UiField v-slot="field" label="Prompt" hide-label :error="check.problems[0] ?? ''">
          <textarea
            :id="field.id" ref="prompt" class="prompt" :value="draft.instructions" rows="8" spellcheck="true" :disabled="readonly" :aria-invalid="field.invalid ? 'true' : undefined"
            placeholder="Sort this support ticket into billing or bug: {{args.ticket}}" data-testid="llm-fn-prompt"
            @input="onPrompt" @click="track" @keyup="track" @select="track"
          />
        </UiField>
        <ul v-if="completion" class="completion" role="listbox" aria-label="Args to put in" data-testid="llm-fn-completion">
          <li v-for="arg in completion.args" :key="arg">
            <button type="button" class="complete" role="option" aria-selected="false" :data-arg="arg" @mousedown.prevent="insert(arg, completion)">{{ placeholderOf(arg) }}</button>
          </li>
        </ul>
        <div v-if="args.length > 0" class="chips" data-testid="llm-fn-arg-chips">
          <span class="chips-label">Put in:</span>
          <button v-for="arg in args" :key="arg" type="button" class="chip" :data-arg="arg" @click="insert(arg)">{{ placeholderOf(arg) }}</button>
        </div>
        <p v-else class="dim">Add args above to read them in the prompt.</p>
        <ul v-if="check.problems.length > 0" class="problems" role="alert" data-testid="llm-fn-prompt-problems">
          <li v-for="problem in check.problems" :key="problem">{{ problem }}</li>
        </ul>
        <ul v-if="check.warnings.length > 0" class="warnings" data-testid="llm-fn-prompt-warnings">
          <li v-for="warning in check.warnings" :key="warning">{{ warning }}</li>
        </ul>
      </UiCard>

      <UiCard title="Answer">
        <UiSegmented :model-value="draft.answer" :options="ANSWERS" label="What it answers" data-testid="llm-fn-answer" @update:model-value="set('answer', $event)" />
        <p v-if="draft.answer === 'text'" class="dim">It answers in words.</p>
        <GinTypeEditor
          v-else :model-value="draft.returns" label="Answer" :readonly="readonly" data-testid="llm-fn-returns"
          @update:model-value="set('returns', $event)" @problems="returnsProblems = $event"
        />
      </UiCard>

      <UiCard title="Fns it may call" subtitle="Each call is checked on its own, and asks whoever it would ask anyway.">
        <UiPicker
          :model-value="draft.fns" :source="fnSource" label="Fns it may call" hide-label placeholder="Search fns" testid="llm-fn-fns"
          :disabled="readonly" @update:model-value="set('fns', $event.flatMap((v) => QualifiedName.safeParse(v).data ?? []))"
        />
      </UiCard>

      <UiCard title="Model">
        <UiSegmented :model-value="draft.modelMode" :options="MODEL_MODES" label="Which model" data-testid="llm-fn-model-mode" @update:model-value="set('modelMode', $event)" />
        <p v-if="draft.modelMode === 'default'" class="dim">The model chats use now; it follows when an admin changes it.</p>
        <template v-else-if="draft.modelMode === 'category'">
          <template v-if="categories !== undefined">
            <UiSelect
              v-if="categoryOptions.length > 1" :model-value="draft.category" :options="categoryOptions" label="Category" :disabled="readonly" data-testid="llm-fn-category"
              @update:model-value="set('category', $event)"
            />
            <p v-else class="dim" data-testid="llm-fn-no-categories">No model categories are set up yet: an admin adds them under Admin › Models.</p>
            <p v-if="categoryModels.length > 0" class="dim" data-testid="llm-fn-category-models">
              Tries {{ categoryModels.map(modelName).join(', then ') }}.
            </p>
          </template>
          <UiInput
            v-else :model-value="draft.category" label="Category" placeholder="fast" hint="A model category's name, as an admin set it up." data-testid="llm-fn-category"
            @update:model-value="set('category', $event)"
          />
        </template>
        <template v-else>
          <div class="model-line" data-testid="llm-fn-model">
            <code v-if="draft.model !== ''">{{ pickedModel?.name ?? draft.model }}</code>
            <span v-else class="dim">No model picked.</span>
            <UiBadge v-if="pickedModel?.blocked" tone="warn" :title="pickedModel.blocked">Can't be used now</UiBadge>
            <UiBadge v-if="pickedModel?.deprecated" tone="warn" :title="deprecatedText(pickedModel)" data-testid="llm-fn-model-deprecated">Deprecated</UiBadge>
            <UiButton size="sm" variant="ghost" data-testid="llm-fn-model-pick" @click="pickingModel = !pickingModel">{{ pickingModel ? 'Close' : draft.model === '' ? 'Pick a model' : 'Change' }}</UiButton>
          </div>
          <ModelPicker
            v-if="pickingModel" :models="models" :current="draft.model === '' ? 'default' : `model:${draft.model}`" :own-choice="false" :limit="100"
            list-height="min(300px, 40vh)" @pick="pickModel"
          />
        </template>
      </UiCard>

      <UiCard title="Limits" subtitle="Empty leaves each to the hub.">
        <div class="grid three">
          <UiInput
            :model-value="draft.maxIterations" type="number" label="Steps" :placeholder="String(LLM_FN_DEFAULT_ITERATIONS)" hint="Model turns, at most."
            data-testid="llm-fn-steps" @update:model-value="set('maxIterations', $event)"
          />
          <UiInput :model-value="draft.maxSpend" type="number" label="Spend (USD)" placeholder="0.10" hint="Per call." data-testid="llm-fn-spend" @update:model-value="set('maxSpend', $event)" />
          <UiInput :model-value="draft.timeout" type="number" label="Timeout (seconds)" placeholder="120" data-testid="llm-fn-timeout" @update:model-value="set('timeout', $event)" />
        </div>
      </UiCard>

      <UiCard title="Sharing">
        <UiVisibility :model-value="draft.share" :people="people" label="Who can use it" :readonly="readonly" data-testid="llm-fn-share" @update:model-value="set('share', $event)" />
        <p class="dim">Private asks no one. Sharing with people asks you; sharing with everyone asks an admin.</p>
      </UiCard>
    </fieldset>

    <UiCard title="Try it" subtitle="Sample args: Try renders the prompt with them, Run runs it with them.">
      <div class="sample" data-testid="llm-fn-sample">
        <GinValueView :key="JSON.stringify(draft.args)" :type="draft.args" :model-value="example" label="Sample args" @update:model-value="set('example', $event)" />
      </div>
      <fieldset class="form" :disabled="readonly">
        <UiSwitch v-model="keepExample" label="Keep these args as its example" data-testid="llm-fn-keep-example" />
        <UiTextarea
          v-if="keepExample" :model-value="draft.exampleResult" label="What it should answer (optional)" :rows="2" data-testid="llm-fn-example-result"
          @update:model-value="set('exampleResult', $event)"
        />
      </fieldset>
      <div class="actions">
        <UiButton icon="play" :loading="trying" data-testid="llm-fn-try" @click="tryIt">Try</UiButton>
        <UiButton v-if="!readonly" variant="primary" icon="check" :loading="saving" data-testid="llm-fn-save" @click="save">Save</UiButton>
        <UiButton
          variant="secondary" icon="sparkles" :loading="running" :disabled="savedFn === undefined" :title="savedFn === undefined ? 'Save it first' : undefined"
          data-testid="llm-fn-run" @click="run"
        >
          Run with these args
        </UiButton>
      </div>

      <ul v-if="saveProblems.length > 0" class="problems box" role="alert" data-testid="llm-fn-save-problems">
        <li v-for="problem in saveProblems" :key="problem">{{ problem }}</li>
      </ul>
      <ul v-if="saveWarnings.length > 0" class="warnings" data-testid="llm-fn-save-warnings">
        <li v-for="warning in saveWarnings" :key="warning">{{ warning }}</li>
      </ul>
      <UiBanner v-if="waiting !== ''" tone="warn" icon="clock" data-testid="llm-fn-save-waiting">{{ waiting }}</UiBanner>
      <UiBanner v-if="tryProblem !== ''" tone="danger" data-testid="llm-fn-try-problem">{{ tryProblem }}</UiBanner>

      <section v-if="tried" class="tried" data-testid="llm-fn-try-result">
        <ul v-if="tried.problems.length > 0" class="problems box" role="alert" data-testid="llm-fn-try-problems">
          <li v-for="problem in tried.problems" :key="problem">{{ problem }}</li>
        </ul>
        <ul v-if="tried.warnings.length > 0" class="warnings" data-testid="llm-fn-try-warnings">
          <li v-for="warning in tried.warnings" :key="warning">{{ warning }}</li>
        </ul>
        <dl class="facts">
          <dt>Model</dt><dd data-testid="llm-fn-try-model"><code>{{ tried.model }}</code></dd>
          <dt>Fns</dt>
          <dd data-testid="llm-fn-try-fns">
            <span v-if="tried.fns.length === 0" class="dim">None: it only answers.</span>
            <span v-for="fn in tried.fns" :key="fn.fn" class="try-fn" :data-available="fn.available">
              <FnPill :name="fn.fn" />
              <UiBadge :tone="fn.available ? 'ok' : 'warn'" :title="fn.blocked">{{ fn.available ? 'Can be used' : fn.blocked ?? "Can't be used now" }}</UiBadge>
            </span>
          </dd>
          <dt>Answer</dt><dd><GinTypeView :model-value="tried.returns" readonly label="Answer" /></dd>
        </dl>
        <h4 class="label">The prompt, with the sample args</h4>
        <pre class="rendered" data-testid="llm-fn-try-prompt">{{ tried.prompt }}</pre>
      </section>

      <UiBanner v-if="runProblem !== ''" tone="danger" data-testid="llm-fn-run-problem">{{ runProblem }}</UiBanner>
      <section v-if="runId" class="ran" data-testid="llm-fn-run-transcript">
        <div class="ran-head">
          <h4 class="label">Its run</h4>
          <RouterLink :to="links.run(runId)" class="open" data-testid="llm-fn-run-open">Open the run page</RouterLink>
        </div>
        <RunTranscriptPane :run="runId" @run="$router.push(links.run($event))" />
      </section>
    </UiCard>
  </div>
</template>

<style scoped>
.llm-fn-editor { display: grid; gap: var(--space-4); min-width: 0; }
.form { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
.form :deep(.ui-card) { min-width: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: var(--space-3); margin-bottom: var(--space-3); }
.grid.three { grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr)); margin-bottom: 0; }
.prompt {
  display: block; width: 100%; min-width: 0; min-height: 160px; padding: var(--space-2) var(--space-3); resize: vertical;
  border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--surface); color: var(--text); font: var(--text-sm) var(--mono); line-height: var(--leading);
}
.prompt:focus-visible { outline: none; border-color: var(--accent); box-shadow: var(--ring); }
.prompt[aria-invalid='true'] { border-color: var(--danger); }
.completion { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: var(--space-2) 0 0; padding: var(--space-2); list-style: none; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.complete, .chip {
  padding: 2px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--accent);
  font: var(--text-xs) var(--mono); cursor: pointer;
}
.complete:hover, .chip:hover, .complete:focus-visible, .chip:focus-visible { border-color: var(--accent); outline: none; }
.chips { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); margin-top: var(--space-2); }
.chips-label { color: var(--text-faint); font-size: var(--text-xs); }
.problems, .warnings { display: grid; gap: var(--space-1); margin: var(--space-2) 0 0; padding-left: var(--space-4); font-size: var(--text-sm); }
.problems { color: var(--danger); }
.problems.box { margin: 0; padding: var(--space-2) var(--space-3) var(--space-2) var(--space-5); border: 1px solid var(--danger-soft); border-radius: var(--radius); }
.warnings { color: var(--text-dim); }
.dim { margin: var(--space-2) 0 0; color: var(--text-faint); font-size: var(--text-sm); }
.model-line { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2); }
.sample { margin-bottom: var(--space-3); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-3) 0; }
.tried, .ran { display: grid; gap: var(--space-3); min-width: 0; padding-top: var(--space-3); border-top: 1px solid var(--border); }
.facts { display: grid; grid-template-columns: minmax(80px, auto) minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; font-size: var(--text-sm); }
dt { color: var(--text-faint); }
dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.try-fn { display: inline-flex; align-items: center; gap: var(--space-1); margin: 0 var(--space-2) var(--space-1) 0; }
.label { margin: 0; color: var(--text-faint); font-size: var(--text-xs); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.rendered { margin: 0; max-height: 360px; overflow: auto; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--code-bg); font: var(--text-xs) var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.ran-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
.open { color: var(--accent); font-size: var(--text-sm); }
</style>
