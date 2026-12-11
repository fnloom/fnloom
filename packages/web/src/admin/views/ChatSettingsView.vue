<script setup lang="ts">
/**
 * Admin › Chat settings: every chat setting (`core/chat-settings.ts`), and for each, for everyone or for one person or
 * group, a default (what a new chat, or a person who never chose, starts with), a lock (it shows in chat settings but
 * can't be changed: "Set by your admin", and the hub refuses a change) and a hide (it isn't shown in chat settings;
 * its default and lock still apply). A person's rules are everyone's, then their groups', then their own.
 */
import {
  CHAT_DETAILS, CHAT_DETAIL_WORDS, CHAT_FN_MODES, CHAT_SECTION_WORDS, CHAT_SETTING_SECTIONS, CHAT_SETTINGS, lockable, REASONING_EFFORTS, REASONING_EFFORT_WORDS,
  REASONING_KEEPS, REASONING_KEEP_WORDS, type ActorId, type ChatSettingInfo, type ChatSettingKey, ChatSettingRules, type ChatSettingRule, type ChatSettingsPolicy, type Json,
} from '@fnloom/core';
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import AppPage from '../../app/AppPage.vue';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiInput, UiSelect, UiSwitch, UiTextarea, type SelectOption } from '../../ui/index.ts';

const { chat, admin, toasts } = useStores();
const store = chat.chatPolicy;
const actors = admin.actors;

onMounted(() => { void store.load(); void actors.load(); });

/** The policy being edited, saved whole. */
/** Replaced whole on each change (a shallow ref: the policy's JSON defaults are too deep for a deep one's types). */
const draft = shallowRef<ChatSettingsPolicy>({ everyone: {}, actors: [] });
watch(() => store.view.value, (view) => { if (view !== undefined) { draft.value = structuredClone(view.value); } }, { immediate: true });
const changed = computed(() => JSON.stringify(draft.value) !== JSON.stringify(store.view.value?.value ?? { everyone: {}, actors: [] }));

/** Whose rules are shown: everyone's, or a person's or group's. */
const EVERYONE = 'everyone';
const who = ref<string>(EVERYONE);
const whoOptions = computed<SelectOption<string>[]>(() => [
  { value: EVERYONE, label: 'Everyone' },
  ...actors.options(['user', 'group']).map((actor) => ({ value: actor.id, label: `${actor.name}${actor.kind === 'group' ? ' (group)' : ''}${ruled.value.has(actor.id) ? ' · has rules' : ''}` })),
]);
const ruled = computed(() => new Set(draft.value.actors.map((one) => one.actor)));
/** The people and groups an admin can give rules to, by id. */
const actorChoices = computed<ActorId[]>(() => actors.options(['user', 'group']).map((actor) => actor.id));

/** The rules shown now. */
const rules = computed<ChatSettingRules>(() => (who.value === EVERYONE ? draft.value.everyone : draft.value.actors.find((one) => one.actor === who.value)?.rules ?? {}));

/** A rule with its unset fields left out; undefined when nothing is left. */
function cleanRule(rule: ChatSettingRule): ChatSettingRule | undefined {
  const { default: value, lock, hide } = rule;
  // for everyone, off is no rule; for a person or group, off says something only against everyone's on
  const keepOff = who.value !== EVERYONE;
  const out: ChatSettingRule = {
    ...(value === undefined ? {} : { default: value }), ...(lock === true || (lock === false && keepOff) ? { lock } : {}), ...(hide === true || (hide === false && keepOff) ? { hide } : {}),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** Set the rules shown now (everyone's, or the person's or group's, which go when empty). */
function setRules(next: ChatSettingRules): void {
  if (who.value === EVERYONE) { draft.value = { ...draft.value, everyone: next }; return; }
  const actor = actorChoices.value.find((one) => one === who.value);
  if (actor === undefined) { return; }
  const others = draft.value.actors.filter((one) => one.actor !== actor);
  draft.value = { ...draft.value, actors: Object.keys(next).length === 0 ? others : [...others, { actor, rules: next }] };
}

/** Change one setting's rule. */
function setRule(key: ChatSettingKey, change: ChatSettingRule): void {
  const rule = cleanRule({ ...rules.value[key], ...change });
  const rest = Object.fromEntries(Object.entries(rules.value).filter(([name]) => name !== key));
  setRules(ChatSettingRules.parse(rule === undefined ? rest : { ...rest, [key]: rule }));
}

/** The default editors: an option list per setting that takes one, else free text (model, agent) or a textarea. */
const NONE = '';
const CHOICES: Partial<Record<ChatSettingKey, readonly SelectOption<string>[]>> = {
  detail: CHAT_DETAILS.map((value) => ({ value, label: CHAT_DETAIL_WORDS[value].label })),
  diffs: [{ value: 'open', label: 'Open' }, { value: 'collapsed', label: 'Collapsed' }, { value: 'summary', label: 'Summary only' }],
  reasoningEffort: REASONING_EFFORTS.map((value) => ({ value, label: REASONING_EFFORT_WORDS[value].label })),
  reasoningKeep: REASONING_KEEPS.map((value) => ({ value, label: REASONING_KEEP_WORDS[value].label })),
  mode: [{ value: 'tools', label: 'Strict tools' }, { value: 'static', label: 'Static toolset' }],
  fnMode: CHAT_FN_MODES.map((value) => ({ value, label: value })),
  contextor: [{ value: 'plain', label: 'Whole conversation' }, { value: 'suggest', label: 'Suggestions' }, { value: 'graph', label: 'Context graph' }],
  citations: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  notify: [{ value: 'all', label: 'Every message' }, { value: 'replies', label: 'Replies to me' }, { value: 'none', label: 'Nothing' }],
};

/** A default as its editor shows it. */
function shownDefault(key: ChatSettingKey): string {
  const value = rules.value[key]?.default;
  if (value === undefined || value === null) { return NONE; }
  if (key === 'citations') { return value === true ? 'on' : 'off'; }
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (key === 'model') { return typeof value['model'] === 'string' ? value['model'] : typeof value['category'] === 'string' ? `category:${value['category']}` : NONE; }
    if (key === 'mode' || key === 'contextor') { return typeof value['type'] === 'string' ? value['type'] : NONE; }
  }
  return typeof value === 'string' ? value : NONE;
}

/** An editor's text as the default the policy keeps (blank: no default). */
function setDefault(key: ChatSettingKey, text: string): void {
  const trimmed = text.trim();
  if (trimmed === NONE) {
    const { default: _gone, ...rest } = rules.value[key] ?? {};
    const rule = cleanRule(rest);
    const others = Object.fromEntries(Object.entries(rules.value).filter(([name]) => name !== key));
    setRules(ChatSettingRules.parse(rule === undefined ? others : { ...others, [key]: rule }));
    return;
  }
  const value: Json = key === 'citations' ? trimmed === 'on'
    : key === 'model' ? (trimmed.startsWith('category:') ? { category: trimmed.slice('category:'.length) } : { model: trimmed })
      : key === 'mode' || key === 'contextor' ? { type: trimmed }
        : key === 'instructions' ? text : trimmed;
  setRule(key, { default: value });
}

const sections = CHAT_SETTING_SECTIONS.map((id) => ({ id, label: CHAT_SECTION_WORDS[id].label, settings: CHAT_SETTINGS.filter((one) => one.section === id) }));
const takesDefault = (info: ChatSettingInfo): boolean => info.value !== undefined;
const optionsOf = (key: ChatSettingKey): readonly SelectOption<string>[] => [{ value: NONE, label: 'No default' }, ...(CHOICES[key] ?? [])];

async function save(): Promise<void> {
  if (await store.save(draft.value)) { toasts.ok('Chat settings saved'); }
}
function discard(): void {
  draft.value = structuredClone(store.view.value?.value ?? { everyone: {}, actors: [] });
}
</script>

<template>
  <AppPage title="Chat settings" guide="people" description="For each chat setting: a default, a lock (shown but can't be changed) or hidden from chat settings, for everyone or a person or group.">
    <template #actions>
      <UiButton variant="ghost" :disabled="!changed || store.saving.value" data-testid="chat-policy-discard" @click="discard">Discard</UiButton>
      <UiButton variant="primary" :disabled="!changed" :loading="store.saving.value" data-testid="chat-policy-save" @click="save">Save</UiButton>
    </template>
    <div class="page" data-testid="chat-policy">
      <UiBanner v-if="store.problem.value !== ''" tone="danger">{{ store.problem.value }}</UiBanner>
      <div class="who">
        <UiSelect v-model="who" :options="whoOptions" label="Rules for" data-testid="chat-policy-who" />
        <p class="dim">
          {{ who === EVERYONE ? 'Everyone’s rules. A group’s rules, then a person’s own, change what they set for them.' : 'These change what everyone’s rules say, for them. Leave a field as it is to keep everyone’s.' }}
        </p>
      </div>
      <section v-for="section in sections" :key="section.id" class="section" :data-section="section.id">
        <h2 class="heading">{{ section.label }}</h2>
        <div class="rows">
          <div v-for="info in section.settings" :key="info.key" class="row" :data-setting="info.key">
            <div class="about">
              <span class="name">{{ info.label }}</span>
              <UiBadge v-if="rules[info.key]?.lock" tone="warn">Locked</UiBadge>
              <UiBadge v-if="rules[info.key]?.hide">Hidden</UiBadge>
              <p class="dim">{{ info.about }}</p>
            </div>
            <div class="default">
              <UiSelect
                v-if="CHOICES[info.key]" :model-value="shownDefault(info.key)" :options="optionsOf(info.key)" :label="`${info.label}: default`" hide-label size="sm"
                :data-testid="`policy-default-${info.key}`" @update:model-value="setDefault(info.key, $event)"
              />
              <UiTextarea
                v-else-if="info.key === 'instructions'" :model-value="shownDefault(info.key)" :label="`${info.label}: default`" hide-label :rows="2" :max-rows="6" placeholder="No default"
                :data-testid="`policy-default-${info.key}`" @update:model-value="setDefault(info.key, $event)"
              />
              <UiInput
                v-else-if="takesDefault(info)" :model-value="shownDefault(info.key)" :label="`${info.label}: default`" hide-label
                :placeholder="info.key === 'model' ? 'No default (a model id, or category:name)' : 'No default (an agent fn, like hub/chat)'"
                :data-testid="`policy-default-${info.key}`" @update:model-value="setDefault(info.key, $event)"
              />
              <span v-else class="dim">No default</span>
            </div>
            <div class="switches">
              <UiSwitch
                :model-value="rules[info.key]?.lock === true" label="Lock" :disabled="!lockable(info.key)" :data-testid="`policy-lock-${info.key}`"
                @update:model-value="setRule(info.key, { lock: $event })"
              />
              <UiSwitch
                :model-value="rules[info.key]?.hide === true" label="Hide" :disabled="!info.inPanel" :data-testid="`policy-hide-${info.key}`"
                @update:model-value="setRule(info.key, { hide: $event })"
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  </AppPage>
</template>

<style scoped>
.page { display: grid; gap: var(--space-5); min-width: 0; }
.who { display: grid; gap: var(--space-2); max-width: 480px; }
.dim { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
.section { display: grid; gap: var(--space-2); min-width: 0; }
.heading { margin: 0; font-size: var(--text-md, var(--text-sm)); font-weight: var(--weight-strong); }
.rows { display: grid; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.row {
  display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) auto; align-items: center; gap: var(--space-4); min-width: 0;
  padding: var(--space-3) var(--space-4); border-top: 1px solid var(--border);
}
.row:first-child { border-top: 0; }
.about { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.about .dim { flex-basis: 100%; }
.name { font-weight: var(--weight-medium); }
.default { min-width: 0; }
.switches { display: flex; gap: var(--space-4); }
@media (max-width: 720px) {
  .row { grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
}
</style>
