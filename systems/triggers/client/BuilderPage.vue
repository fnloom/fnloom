<script setup lang="ts">
/**
 * The trigger builder (`/s/triggers/new`), step by step, one step per screen on a phone:
 *
 * 1. **When:** search the event catalog by words (only the events the person may listen to), each with what it means
 *    and a sample; or type a pattern (`tasks/*`).
 * 2. **Only if:** field rules over the events' payload (enums as a choice, numbers compared), all or any of them.
 * 3. **Do:** a reaction (only those the admin allows; the hub refuses any other when it is saved) and its fn, and its
 *    args as a form of the fn's fields, with what happened dropped in as `{{event.payload.x}}` chips.
 * 4. **Limits:** how it gathers events (each, debounce, batch, once, a cooldown), its own limits, when you hear about
 *    it, and its name.
 *
 * A live preview tries the draft on its events' samples, or on the last real ones, on every change (`triggers/test`
 * with the definition: a dry run that calls nothing). Save runs `triggers/save_trigger` as the person: its approval
 * card shows here, and the trigger's page opens once it is saved. `?edit=` changes one of the person's triggers (a new
 * version), `?copy=` starts from one as a new trigger; `?events=` and `?target=` come from other pages ("React when
 * this changes…", "Run this when…").
 */
import { payloadFieldsOf, QualifiedName, type EventTypeRecord, type FnSearchHit, type GinTypeDef, type Json, type PayloadField, type TriggerPreset, type TriggerRules } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { useAppParts } from '@fnloom/sdk/client-ui';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { TriggersContract } from '../shared/index.ts';
import { TriggerPayload, type TestOutcome } from '../shared/types.ts';
import {
  chipsOf, definitionOf, draftOf, emptyDraft, fitsPreset, OP_WORDS, opsFor, presets, ruleProblems, sharedFields, takesValue, type BuilderDraft, type FieldRule,
} from './builder.ts';
import { eventWords, localOf, outcomesOf, TRIGGER_FNS, TRIGGER_PAGES } from './logic.ts';
import { fnShape, read, triggerRules } from './reads.ts';

const props = defineProps<PageViewOf<TriggersContract>>();
const host = props.host;
const { Frame, Button, Input, Select, Badge, Banner, Approval, FnPill } = host.components;
const { Segmented } = useAppParts().components;

const editing = computed(() => host.query.get('edit') ?? '');
const copying = computed(() => host.query.get('copy') ?? '');
const STEPS = [{ value: '1', label: 'When' }, { value: '2', label: 'Only if' }, { value: '3', label: 'Do' }, { value: '4', label: 'Limits' }] as const;
const step = computed({ get: () => host.query.get('step') ?? '1', set: (value: string) => { host.query.set({ step: value === '1' ? undefined : value }); } });

const draft = ref<BuilderDraft>(emptyDraft());
const rules = shallowRef<TriggerRules | undefined>(undefined);
const loadProblem = ref('');
const runs = host.runs({ title: () => 'New trigger' });
onBeforeUnmount(() => { runs.close(); });

// ─── the chosen events and their payloads ────────────────────────────────────
const types = ref(new Map<string, EventTypeRecord>());
async function typeOf(name: string): Promise<EventTypeRecord | undefined> {
  if (types.value.has(name)) return types.value.get(name);
  try {
    const found = (await host.hub.caller('eventTypes').call({ text: name })).find((one) => one.name === name);
    if (found !== undefined) types.value = new Map([...types.value, [name, found]]);
    return found;
  } catch {
    return undefined;
  }
}
const chosen = computed(() => draft.value.events.flatMap((name) => { const type = types.value.get(name); return type === undefined ? [] : [type]; }));
const fields = computed((): PayloadField[] => (chosen.value.length === draft.value.events.length ? sharedFields(chosen.value.map((type) => type.decl.payload)) : []));

// ─── step 1: search the catalog ──────────────────────────────────────────────
const words = ref('');
const found = shallowRef<EventTypeRecord[]>([]);
const searching = ref(false);
const pattern = ref('');
const opened = ref('');
let searchTimer: ReturnType<typeof setTimeout> | undefined;
async function search(): Promise<void> {
  searching.value = true;
  try {
    found.value = await host.hub.caller('eventTypes').call(words.value.trim() === '' ? {} : { text: words.value.trim() });
    for (const type of found.value) if (!types.value.has(type.name)) types.value = new Map([...types.value, [type.name, type]]);
  } catch (error) {
    host.notify.error('Couldn’t search the events', error instanceof Error ? error.message : undefined);
  } finally {
    searching.value = false;
  }
}
watch(words, () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { void search(); }, 300); });
function toggle(name: string): void {
  draft.value.events = draft.value.events.includes(name) ? draft.value.events.filter((one) => one !== name) : [...draft.value.events, name];
}
function addPattern(): void {
  const text = pattern.value.trim();
  if (text === '' || draft.value.events.includes(text)) return;
  draft.value.events = [...draft.value.events, text];
  pattern.value = '';
}
const sampleOf = (type: EventTypeRecord): string => JSON.stringify(type.decl.sample, null, 2);

// ─── step 2: rules ───────────────────────────────────────────────────────────
const problems = computed(() => ruleProblems(draft.value.rules, fields.value));
function addRule(): void {
  const field = fields.value.find((one) => opsFor(one).length > 0);
  if (field === undefined) return;
  draft.value.rules = [...draft.value.rules, { field: field.name, op: opsFor(field)[0] ?? 'is', value: field.values?.[0] === undefined ? '' : String(field.values[0]) }];
}
function setField(rule: FieldRule, name: string): void {
  const field = fields.value.find((one) => one.name === name);
  rule.field = name;
  const ops = field === undefined ? [] : opsFor(field);
  if (!ops.includes(rule.op)) rule.op = ops[0] ?? 'is';
  rule.value = field?.kind === 'enum' ? String(field.values?.[0] ?? '') : '';
}
const fieldOf = (name: string): PayloadField | undefined => fields.value.find((one) => one.name === name);
const fieldChoices = computed(() => fields.value.filter((field) => opsFor(field).length > 0).map((field) => ({ value: field.name, label: field.name })));
const MATCH = [{ value: 'all', label: 'All of these' }, { value: 'any', label: 'Any of these' }];

// ─── step 3: what it does ────────────────────────────────────────────────────
const offered = computed(() => presets(rules.value?.presets));
const target = shallowRef<{ fn: string; kind: string; args?: GinTypeDef | undefined; description?: string | undefined } | undefined>(undefined);
watch(() => draft.value.target, async (fn) => {
  if (fn === '') { target.value = undefined; return; }
  const shape = await fnShape(host, fn);
  target.value = shape === undefined ? undefined : { fn, kind: shape.kind, args: shape.args, description: shape.description };
}, { immediate: true });
/** The target's top-level args, read as a payload's fields are. */
const targetFields = computed(() => (target.value?.args === undefined ? [] : payloadFieldsOf(target.value.args)));
function choose(preset: TriggerPreset): void {
  draft.value.preset = preset;
  const fixed = presets().find((one) => one.preset === preset)?.fn;
  draft.value.target = fixed ?? '';
  draft.value.args = {};
  draft.value.rawArgs = undefined;
  fnWords.value = '';
  fnHits.value = [];
}
const fnWords = ref('');
const fnHits = shallowRef<FnSearchHit[]>([]);
async function findFns(): Promise<void> {
  const preset = presets().find((one) => one.preset === draft.value.preset);
  try {
    const page = await host.hub.caller('searchFns').call({ items: ['fn'], ...(fnWords.value.trim() === '' ? {} : { text: fnWords.value.trim() }), ...(preset?.kind === undefined ? {} : { kinds: [QualifiedName.parse(preset.kind)] }), limit: 12 });
    fnHits.value = page.items.filter((hit) => fitsPreset(draft.value.preset, hit.name, hit.kind));
  } catch (error) {
    host.notify.error('Couldn’t find fns', error instanceof Error ? error.message : undefined);
  }
}
const picking = computed(() => presets().find((one) => one.preset === draft.value.preset)?.fn === undefined);
const chips = computed(() => chipsOf(fields.value));
const focused = ref('');
function insert(field: string, path: string): void {
  const now = draft.value.args[field] ?? '';
  draft.value.args = { ...draft.value.args, [field]: `${now}${now === '' || now.endsWith(' ') ? '' : ' '}{{${path}}}` };
}
const argProblems = computed(() => {
  if (target.value?.args === undefined || draft.value.rawArgs !== undefined) return {};
  const out: Record<string, string> = {};
  for (const line of definitionOf(draft.value, { fields: fields.value, argsType: target.value.args }).problems) {
    const field = targetFields.value.find((one) => line.startsWith(`${one.name} `));
    if (field !== undefined) out[field.name] = line;
  }
  return out;
});

// ─── step 4: limits ──────────────────────────────────────────────────────────
const MODES = [{ value: 'each', label: 'Each event' }, { value: 'debounce', label: 'Once it settles' }, { value: 'batch', label: 'In batches' }, { value: 'once', label: 'Once per thing' }];
const NOTIFY = [{ value: 'failed', label: 'When a firing fails' }, { value: 'always', label: 'Every firing' }, { value: 'never', label: 'Never' }];

// ─── the whole, the preview and saving ───────────────────────────────────────
const built = computed(() => definitionOf(draft.value, { fields: fields.value, argsType: target.value?.args }));
const tryOn = ref<'sample' | 'recent'>('sample');
const outcomes = shallowRef<TestOutcome[]>([]);
const trying = ref(false);
let tryTimer: ReturnType<typeof setTimeout> | undefined;
async function tryIt(): Promise<void> {
  if (draft.value.events.length === 0 || target.value === undefined) { outcomes.value = []; return; }
  trying.value = true;
  const answer = await read(host, TRIGGER_FNS.test, { definition: built.value.definition, ...(tryOn.value === 'recent' ? { event: 'recent' } : {}) });
  trying.value = false;
  outcomes.value = answer.ok ? outcomesOf(answer.output) : [{ event: tryOn.value, problems: [answer.problem] }];
}
watch([() => JSON.stringify(built.value.definition), tryOn], () => { clearTimeout(tryTimer); tryTimer = setTimeout(() => { void tryIt(); }, 600); });
const pretty = (value: Json | undefined): string => JSON.stringify(value ?? null, null, 2);

const saving = ref(false);
async function save(): Promise<void> {
  saving.value = true;
  const name = draft.value.name.trim();
  const outcome = await runs.run(TRIGGER_FNS.save, { definition: built.value.definition, ...(name === '' ? {} : { name }), ...(editing.value === '' ? {} : { trigger: `triggers/${editing.value}` }) });
  saving.value = false;
  if (!outcome.ok) { host.notify.error('It wasn’t saved', outcome.problem); return; }
  const saved = typeof outcome.output === 'object' && outcome.output !== null && !Array.isArray(outcome.output) && typeof outcome.output['trigger'] === 'string' ? outcome.output['trigger'] : undefined;
  host.notify.ok(editing.value === '' ? 'Trigger saved' : 'Trigger changed');
  host.go(saved === undefined ? { page: TRIGGER_PAGES.list } : { page: TRIGGER_PAGES.item, path: [localOf(saved)], query: {} });
}
async function decide(approve: boolean, remember: Parameters<typeof runs.approve>[2], reason: string, answer: Json | undefined): Promise<void> {
  const approval = runs.approvals[0];
  if (approval !== undefined && !(await runs.approve(approval, approve, remember, reason, answer))) host.notify.error("Couldn't send your answer", runs.problem);
}
const blocked = computed(() => rules.value !== undefined && !rules.value.mayMake);
const notAllowed = computed(() => rules.value !== undefined && !rules.value.presets.includes(draft.value.preset));

// ─── starting: from scratch, another page, or a trigger to change or copy ────
onMounted(async () => {
  rules.value = await triggerRules(host);
  const from = editing.value || copying.value;
  if (from !== '') {
    const shape = await fnShape(host, `triggers/${from}`);
    const payload = TriggerPayload.safeParse(shape?.payload);
    if (!payload.success) { loadProblem.value = `There is no trigger ${from} of yours to ${editing.value ? 'change' : 'copy'}.`; return; }
    for (const name of payload.data.on.events) await typeOf(name);
    const loadedFields = sharedFields(payload.data.on.events.flatMap((name) => { const type = types.value.get(name); return type === undefined ? [] : [type.decl.payload]; }));
    draft.value = draftOf(payload.data, loadedFields, editing.value ? '' : `copy of ${from.replace(/_/g, ' ')}`);
    return;
  }
  const events = (host.query.get('events') ?? '').split(',').map((one) => one.trim()).filter((one) => one !== '');
  const fn = host.query.get('target') ?? '';
  const preset = fn === '' ? undefined : fitsTarget(fn, (await fnShape(host, fn))?.kind);
  draft.value = emptyDraft({ events, ...(preset === undefined ? {} : { preset, target: fn }) });
  for (const name of events) await typeOf(name);
  if (preset !== undefined && events.length > 0) step.value = '2';
  void search();
});
/** The preset a fn given from another page is. */
function fitsTarget(fn: string, kind: string | undefined): TriggerPreset {
  return presets().find((one) => fitsPreset(one.preset, fn, kind))?.preset ?? 'fn';
}
const title = computed(() => (editing.value ? `Change ${editing.value.replace(/_/g, ' ')}` : 'New trigger'));
const at = computed(() => STEPS.findIndex((one) => one.value === step.value));
const sampleTitle = (type: EventTypeRecord): string => type.decl.title.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_whole, key: string) => { const value = type.decl.sample[key]; return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''; });
</script>

<template>
  <Frame :title="title" description="What happens, only if what, and what it does then: tried live on a sample as you build it." width="wide" keep-title>
    <template #crumb><a :href="host.href({ page: TRIGGER_PAGES.list })" @click.prevent="host.go({ page: TRIGGER_PAGES.list })">Triggers</a></template>
    <Banner v-if="loadProblem" tone="warn">{{ loadProblem }}</Banner>
    <Banner v-if="blocked" tone="warn" data-testid="builder-blocked">An admin chose who may make triggers, and you aren’t one of them for now. You can still build one and try it.</Banner>
    <Banner v-if="rules?.paused" tone="warn">An admin paused every trigger for now: yours will fire once they are on again.</Banner>
    <section v-if="runs.approvals.length > 0" class="waiting"><Approval :approval="runs.approvals[0]!" in-chat @decide="decide" /></section>

    <div class="builder" data-testid="trigger-builder">
      <div class="steps">
        <Segmented :model-value="step" :options="STEPS.map((one, index) => ({ value: one.value, label: `${index + 1}. ${one.label}` }))" label="Step" data-testid="builder-steps" @update:model-value="step = $event" />

        <!-- 1. when -->
        <section v-if="step === '1'" class="step" data-testid="builder-step-when">
          <h2 class="title">When this happens</h2>
          <div v-if="draft.events.length > 0" class="chosen" data-testid="builder-chosen">
            <span v-for="name in draft.events" :key="name" class="chip">
              {{ types.get(name) ? eventWords(name) : name }} <code>{{ name }}</code>
              <button type="button" class="x" :aria-label="`Remove ${name}`" @click="toggle(name)">×</button>
            </span>
          </div>
          <Input v-model="words" type="search" label="Find an event" placeholder="a task is done, a mail came, a run failed" icon="search" clearable data-testid="builder-event-search" />
          <p v-if="searching" class="dim">Searching…</p>
          <ul class="catalog" data-testid="builder-catalog">
            <li v-for="type in found" :key="type.name" class="type" :class="{ picked: draft.events.includes(type.name) }" :data-event="type.name">
              <div class="type-head">
                <div class="type-words"><strong>{{ eventWords(type.name) }}</strong> <code>{{ type.name }}</code></div>
                <Button size="sm" :variant="draft.events.includes(type.name) ? 'secondary' : 'primary'" :icon="draft.events.includes(type.name) ? 'check' : 'plus'" :data-testid="`builder-pick-${type.name}`" @click="toggle(type.name)">{{ draft.events.includes(type.name) ? 'Chosen' : 'Choose' }}</Button>
              </div>
              <p class="desc">{{ type.decl.description }}</p>
              <button type="button" class="link" @click="opened = opened === type.name ? '' : type.name">{{ opened === type.name ? 'Hide the sample' : 'See a sample' }}</button>
              <div v-if="opened === type.name" class="sample"><p class="dim">“{{ sampleTitle(type) }}”</p><pre>{{ sampleOf(type) }}</pre></div>
            </li>
          </ul>
          <p v-if="!searching && found.length === 0" class="dim">No event you may listen to matches. Try other words.</p>
          <form class="pattern" @submit.prevent="addPattern">
            <Input v-model="pattern" size="sm" label="Or a pattern" placeholder="tasks/* or */mail.received" hint="A system’s every event, or one kind from every system." data-testid="builder-pattern" />
            <Button size="sm" type="submit" :disabled="pattern.trim() === ''">Add</Button>
          </form>
        </section>

        <!-- 2. only if -->
        <section v-else-if="step === '2'" class="step" data-testid="builder-step-rules">
          <h2 class="title">Only if</h2>
          <Banner v-if="draft.rawWhen && draft.rules.length === 0" tone="neutral">
            It reacts only {{ draft.whenAsked ? `when ${draft.whenAsked}` : 'when a condition written by hand holds' }}. That condition is kept as it is.
            <template #actions><Button size="sm" variant="ghost" @click="draft.rawWhen = undefined; draft.whenAsked = undefined">Replace it with rules</Button></template>
          </Banner>
          <p v-else-if="draft.events.length === 0" class="dim">Pick an event first.</p>
          <p v-else-if="fields.length === 0" class="dim">{{ draft.events.some((name) => name.includes('*')) ? 'A pattern’s events can differ, so there are no fields to rule on: it reacts to each one.' : 'These events share no fields to rule on: it reacts to each one.' }}</p>
          <template v-else>
            <Segmented v-if="draft.rules.length > 1" v-model="draft.match" :options="MATCH" label="Match" />
            <p v-if="draft.rules.length === 0" class="dim">No rules: it reacts to every one of these events.</p>
            <div v-for="(rule, index) in draft.rules" :key="index" class="rule" data-testid="builder-rule">
              <Select :model-value="rule.field" :options="fieldChoices" label="Field" size="sm" @update:model-value="setField(rule, $event)" />
              <Select v-model="rule.op" :options="opsFor(fieldOf(rule.field) ?? { kind: 'other', optional: false }).map((op) => ({ value: op, label: OP_WORDS[op] }))" label="Is" size="sm" />
              <template v-if="takesValue(rule.op)">
                <Select v-if="fieldOf(rule.field)?.kind === 'enum'" v-model="rule.value" :options="(fieldOf(rule.field)?.values ?? []).map((value) => ({ value: String(value), label: String(value) }))" label="Value" size="sm" />
                <Input v-else v-model="rule.value" size="sm" label="Value" :type="fieldOf(rule.field)?.kind === 'num' ? 'number' : 'text'" :error="problems.get(index)" data-testid="builder-rule-value" />
              </template>
              <Button size="sm" variant="ghost" icon="trash" :aria-label="`Remove the rule on ${rule.field}`" @click="draft.rules = draft.rules.filter((_one, at) => at !== index)" />
              <p v-if="fieldOf(rule.field)?.docs" class="docs">{{ fieldOf(rule.field)?.docs }}</p>
            </div>
            <div><Button size="sm" icon="plus" data-testid="builder-add-rule" @click="addRule">Add a rule</Button></div>
          </template>
        </section>

        <!-- 3. do -->
        <section v-else-if="step === '3'" class="step" data-testid="builder-step-do">
          <h2 class="title">Then do this</h2>
          <div class="presets" role="radiogroup" aria-label="What it does">
            <button
              v-for="one in offered" :key="one.preset" type="button" role="radio" class="preset" :class="{ on: draft.preset === one.preset }" :aria-checked="draft.preset === one.preset"
              :data-testid="`builder-preset-${one.preset}`" @click="choose(one.preset)"
            >
              <strong>{{ one.label }}</strong><span>{{ one.about }}</span>
            </button>
          </div>
          <Banner v-if="notAllowed" tone="warn">An admin doesn’t let triggers do this: pick another.</Banner>
          <div v-if="picking" class="pick">
            <form class="pattern" @submit.prevent="findFns">
              <Input v-model="fnWords" size="sm" type="search" label="Which fn" placeholder="Find one of yours" data-testid="builder-fn-search" />
              <Button size="sm" type="submit">Find</Button>
            </form>
            <ul v-if="fnHits.length > 0" class="hits">
              <li v-for="hit in fnHits" :key="hit.name"><button type="button" class="link" @click="draft.target = hit.name; fnHits = []"><code>{{ hit.name }}</code> {{ hit.description }}</button></li>
            </ul>
          </div>
          <div v-if="draft.target" class="target"><FnPill :name="draft.target" /><span class="dim">{{ target?.description }}</span></div>
          <Banner v-if="draft.rawArgs" tone="neutral">
            Its args were written by hand: they are kept as they are.
            <template #actions><Button size="sm" variant="ghost" @click="draft.rawArgs = undefined">Fill them in here</Button></template>
          </Banner>
          <div v-else-if="targetFields.length > 0" class="args" data-testid="builder-args">
            <p class="dim">Fill in what it gets. Drop in what happened with the chips under a field.</p>
            <div v-for="field in targetFields" :key="field.name" class="arg">
              <Input
                :model-value="draft.args[field.name] ?? ''" :label="`${field.name}${field.optional ? ' (optional)' : ''}`" :hint="field.docs" :error="argProblems[field.name]"
                :data-testid="`builder-arg-${field.name}`" @update:model-value="draft.args = { ...draft.args, [field.name]: $event }" @focusin="focused = field.name"
              />
              <div v-if="focused === field.name && chips.length > 0" class="chips" :data-testid="`builder-chips-${field.name}`">
                <button v-for="chip in chips" :key="chip.path" type="button" class="chip-btn" :title="`{{${chip.path}}}`" @mousedown.prevent @click="insert(field.name, chip.path)">+ {{ chip.label }}</button>
              </div>
            </div>
          </div>
        </section>

        <!-- 4. limits -->
        <section v-else class="step" data-testid="builder-step-limits">
          <h2 class="title">Limits and asking</h2>
          <Input v-model="draft.name" label="Name" :placeholder="editing ? 'As it is' : 'notify me of done tasks'" hint="What it does, in a few words." data-testid="builder-name" />
          <Select v-model="draft.mode" :options="MODES" label="Fire" data-testid="builder-mode" />
          <div class="grid">
            <Input v-if="draft.mode === 'debounce' || draft.mode === 'batch'" v-model="draft.waitSeconds" type="number" :label="draft.mode === 'debounce' ? 'Quiet for (seconds)' : 'Gather for (seconds)'" placeholder="60" />
            <Input v-if="draft.mode === 'batch'" v-model="draft.batchMax" type="number" label="At most per batch" placeholder="100" />
            <Input v-model="draft.cooldownMinutes" type="number" label="At most once every (minutes)" placeholder="No wait" />
            <Input v-model="draft.perHour" type="number" label="Firings an hour" placeholder="60" />
            <Input v-model="draft.perDay" type="number" label="Firings a day" placeholder="500" />
            <Input v-model="draft.maxSpend" type="number" label="Spend per firing ($)" placeholder="No cap" />
            <Input v-model="draft.spendPerDay" type="number" label="Spend a day ($)" placeholder="5" />
          </div>
          <Select v-model="draft.notify" :options="NOTIFY" label="Tell me" />
          <p v-if="rules" class="dim">It stops on chains of more than {{ rules.maxDepth }} triggers in a row, and never fires on what its own runs cause.</p>
        </section>

        <div class="nav">
          <Button v-if="at > 0" variant="ghost" icon="chevron-left" @click="step = STEPS[at - 1]?.value ?? '1'">Back</Button>
          <span class="grow" />
          <Button v-if="at < STEPS.length - 1" variant="primary" icon-right="chevron-right" :disabled="step === '1' && draft.events.length === 0" data-testid="builder-next" @click="step = STEPS[at + 1]?.value ?? '4'">Next</Button>
        </div>
      </div>

      <aside class="preview" aria-labelledby="builder-preview-title" data-testid="builder-preview">
        <div class="preview-head">
          <h2 id="builder-preview-title" class="title">Try it</h2>
          <Segmented v-model="tryOn" :options="[{ value: 'sample', label: 'Sample' }, { value: 'recent', label: 'Recent' }]" label="Try it on" />
        </div>
        <p class="dim">Nothing is called: this works out what it would do.</p>
        <ul v-if="built.problems.length > 0" class="problems" data-testid="builder-problems"><li v-for="line in built.problems" :key="line">{{ line }}</li></ul>
        <p v-if="trying" class="dim">Trying…</p>
        <div v-for="outcome in outcomes" :key="outcome.event" class="outcome" data-testid="builder-outcome">
          <Badge :tone="outcome.problems.length > 0 ? 'danger' : outcome.when === false ? 'neutral' : 'ok'" dot>{{ outcome.problems.length > 0 ? 'A problem' : outcome.when === false ? 'Would not react' : 'Would react' }}</Badge>
          <pre v-if="outcome.args !== undefined && outcome.when !== false">{{ pretty(outcome.args) }}</pre>
          <p v-for="line in outcome.problems" :key="line" class="problem">{{ line }}</p>
        </div>
        <Button variant="primary" block :loading="saving" :disabled="built.problems.length > 0 || notAllowed" data-testid="builder-save" @click="save">{{ editing ? 'Save a new version' : 'Save the trigger' }}</Button>
        <p class="dim">Saving asks you first, on a card that says what it does.</p>
      </aside>
    </div>
  </Frame>
</template>

<style scoped>
.waiting { margin-bottom: var(--space-4); }
.builder { display: grid; grid-template-columns: minmax(0, 1fr) minmax(16rem, 22rem); gap: var(--space-5); align-items: start; }
.steps { display: grid; gap: var(--space-4); min-width: 0; }
.step { display: grid; gap: var(--space-3); min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.docs { grid-column: 1 / -1; margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
code { font-family: var(--mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.chosen { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.chip { display: inline-flex; align-items: center; gap: var(--space-1); max-width: 100%; padding: 2px var(--space-2); border-radius: var(--radius-full); background: var(--accent-soft); color: var(--text); font-size: var(--text-sm); overflow-wrap: anywhere; }
.x { border: 0; background: none; color: var(--text-dim); font-size: var(--text-md); line-height: 1; cursor: pointer; }
.catalog, .hits { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.type { display: grid; gap: var(--space-1); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.type.picked { border-color: var(--accent); }
.type-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.type-words { min-width: 0; overflow-wrap: anywhere; }
.desc { margin: 0; font-size: var(--text-sm); color: var(--text-dim); }
.link { justify-self: start; padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--text-sm); text-align: left; cursor: pointer; }
.sample pre, .outcome pre { margin: var(--space-1) 0 0; padding: var(--space-2); border-radius: var(--radius); background: var(--code-bg); font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.pattern { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
.pattern > :first-child { flex: 1 1 14rem; min-width: 0; }
.rule { display: grid; grid-template-columns: minmax(7rem, 1fr) minmax(7rem, 1fr) minmax(7rem, 1.4fr) auto; align-items: end; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.presets { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); gap: var(--space-2); }
.preset { display: grid; gap: 2px; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); font: inherit; text-align: left; cursor: pointer; }
.preset span { color: var(--text-dim); font-size: var(--text-xs); }
.preset.on { border-color: var(--accent); box-shadow: var(--ring); }
.preset:focus-visible { outline: none; box-shadow: var(--ring); }
.target { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.args { display: grid; gap: var(--space-3); }
.arg { display: grid; gap: var(--space-1); }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.chip-btn { padding: 2px var(--space-2); border: 1px dashed var(--border-strong); border-radius: var(--radius-full); background: var(--surface-2); color: var(--text); font-size: var(--text-xs); cursor: pointer; }
.chip-btn:hover { border-color: var(--accent); color: var(--accent); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: var(--space-3); }
.nav { display: flex; align-items: center; gap: var(--space-2); }
.grow { flex: 1; }
.preview { position: sticky; top: var(--space-4); display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.preview-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.problems { margin: 0; padding-left: var(--space-4); color: var(--warn); font-size: var(--text-sm); }
.outcome { display: grid; gap: var(--space-1); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); overflow-wrap: anywhere; }
@media (max-width: 860px) {
  .builder { grid-template-columns: 1fr; }
  .preview { position: static; }
}
@media (max-width: 560px) {
  .rule { grid-template-columns: 1fr auto; }
  .rule > :nth-child(2), .rule > :nth-child(3) { grid-column: 1 / 2; }
}
</style>
