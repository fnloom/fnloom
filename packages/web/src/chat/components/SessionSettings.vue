<script setup lang="ts">
/**
 * A chat's settings, in sections that open and close (`SettingsSection`; which are open is remembered for the person,
 * on all their devices), each setting drawn as the person's admin policy says (`PolicySetting`: hidden, locked with
 * "Set by your admin", or as it is):
 *
 * - Look & detail: the Detail level (`core/chat-settings.ts`: every call or grouped, reasoning or not, or Dense) and how
 *   diffs show, saved for the person everywhere;
 * - Model & reasoning: the model, how hard it reasons and whether earlier turns' reasoning goes back to it;
 * - Agent & instructions: who answers, the chat mode, this chat's own instructions (sent to the model with the
 *   person's message, in a hidden block the message lists, never in place of the agent's system prompt), the context
 *   (contextor, and a dry run of what a message would get) and citations;
 * - Systems & instances: which systems it uses (each with its status, names, switches and badges in fixed columns; a
 *   system with several instances lists them under its switch, each with its own switch, what it is and its roots);
 * - Limits & cost: how urgent its turns are, and what it has spent;
 * - Compaction; Sharing: what the person hears about it, and who is in it.
 *
 * Changes save as they are made.
 */
import {
  CHAT_DETAILS, CHAT_DETAIL_WORDS, CHAT_SECTION_WORDS, CHAT_SETTINGS, DEFAULT_OPEN_SECTIONS, REASONING_EFFORTS, REASONING_EFFORT_WORDS, REASONING_KEEPS, REASONING_KEEP_WORDS, settingState,
  type ChatDetail, type ChatPolicyView, type ChatReasoning, type ChatSettingKey, type ChatSettingSection, type ReasoningEffortChoice, type ReasoningKeep,
  PRIORITIES, type ChatCapabilities, type DiffShow, type ChatModeConfig, type CompactionSettings, type CompactionsView, type ContextorConfig, type NotifyChoice, type Priority, type QualifiedName, type SelectionReport, type Session, type SessionInstancesPatch, type SystemName, type InstanceName, type ChatInstance, instanceDescription, rootLine,
} from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiBadge, UiBanner, UiButton, UiSegmented, UiSelect, UiSwitch, UiTextarea, type SegmentOption, type SelectOption } from '../../ui/index.ts';
import { humanize } from '../logic/labels.ts';
import { agentOptions, modelLabel } from '../logic/session.ts';
import { chosenModel, deprecatedText } from '../logic/models.ts';
import { CONTEXTOR_CHOICES, contextorFrom, defaultContextor, defaultMode, MODE_CHOICES, modeFrom } from '../logic/modes.ts';
import ChatModeSettings from './ChatModeSettings.vue';
import SelectionPreview from './SelectionPreview.vue';
import SessionPeople from './SessionPeople.vue';
import ChatCostSection from './ChatCostSection.vue';
import CompactionSettingsForm from './CompactionSettingsForm.vue';
import { inForce, sizeText } from '../logic/compaction.ts';
import PolicySetting from './PolicySetting.vue';
import SettingsSection from './SettingsSection.vue';

const props = withDefaults(defineProps<{
  session: Session;
  systems: ChatCapabilities['systems'];
  notify: NotifyChoice;
  agent: string;
  /** The agents that can answer here. */
  agents?: ChatCapabilities['agents'];
  /** The models the hub can call. */
  models?: ChatCapabilities['models'];
  /** The priority its turns get now, once the hub has said. */
  priority?: Priority | undefined;
  /** A person's or agent's name. */
  nameOf: (actor: Session['participants'][number]) => string;
  /** The dry run of this chat's contextor for a message, once one was asked for. */
  preview?: { readonly report: SelectionReport | undefined; readonly loading: boolean; readonly problem: string };
  /** A change of the session is on its way to the hub. */
  saving?: boolean;
  /** The chat's compactions and compaction settings, once read. */
  compaction?: CompactionsView | undefined;
  /** A compaction is on its way (Compact now). */
  compacting?: boolean;
  /** The chat is answering: it can't be compacted now. */
  running?: boolean;
  /** How the chat looks to the person (saved for them on the hub): the Detail level and how diffs show. */
  view?: { readonly detail: ChatDetail; readonly diffs: DiffShow };
  /** The person's chat settings policy: what their admin gave a default, locked or hid. */
  policy?: ChatPolicyView | undefined;
  /** The sections the person left open; undefined until they open or close one. */
  openSections?: readonly string[] | undefined;
}>(), { view: () => ({ detail: 'grouped-reasoning', diffs: 'collapsed' }), policy: undefined, openSections: undefined, priority: undefined, agents: () => [], models: () => [], preview: () => ({ report: undefined, loading: false, problem: '' }), saving: false, compaction: undefined, compacting: false, running: false });
const emit = defineEmits<{
  notify: [choice: NotifyChoice]; systems: [systems: SystemName[] | 'all']; priority: [priority: Priority]; agent: [fn: QualifiedName];
  /** Which instances of a system this chat uses (`null`: no choice, every one on). */
  instances: [patch: SessionInstancesPatch];
  /** The person wants to change the model: the chat opens the model picker. */
  pickModel: [];
  /** This chat's chat mode or contextor; `null` goes back to the agent's. */
  mode: [mode: ChatModeConfig | null];
  contextor: [contextor: ContextorConfig | null];
  /** This chat's own instructions (sent with the person's message); `null` takes them away. */
  instructions: [text: string | null];
  /** Ask what a message would get from the contextor now. */
  preview: [text: string];
  /** "Use citations" on or off. */
  citations: [on: boolean];
  /** Compact the chat now. */
  compactNow: [];
  /** This chat's own compaction settings; `null` goes back to the person's, the admin's or the hub's. */
  compactionSettings: [settings: CompactionSettings | null];
  /** A change to how the chat looks to the person. */
  detail: [detail: ChatDetail];
  diffs: [show: DiffShow];
  /** This chat's reasoning controls; `null` goes back to the model's own. */
  reasoning: [reasoning: ChatReasoning | null];
  /** The sections now open. */
  openSections: [open: string[]];
}>();

/** Which sections are open: the person's, else the first few. */
const opened = computed(() => new Set(props.openSections ?? DEFAULT_OPEN_SECTIONS));
function setOpen(section: ChatSettingSection, open: boolean): void {
  const next = new Set(opened.value);
  if (open) { next.add(section); } else { next.delete(section); }
  emit('openSections', [...next]);
}
/** A section is drawn when one of its settings shows (the policy may hide them all). */
const sectionShows = (section: ChatSettingSection): boolean => CHAT_SETTINGS.some((one) => one.section === section && one.inPanel && !settingState(props.policy, one.key).hidden);
const words = CHAT_SECTION_WORDS;
const isLocked = (key: ChatSettingKey): boolean => settingState(props.policy, key).locked;

const DETAILS: readonly SelectOption<ChatDetail>[] = CHAT_DETAILS.map((detail) => ({ value: detail, label: CHAT_DETAIL_WORDS[detail].label }));
const detailAbout = computed(() => CHAT_DETAIL_WORDS[props.view.detail].about);

/** The reasoning controls: each choice, with "the model's own" for none. */
const EFFORTS: readonly SelectOption<ReasoningEffortChoice | 'default'>[] = [{ value: 'default', label: 'Model default' }, ...REASONING_EFFORTS.map((effort) => ({ value: effort, label: REASONING_EFFORT_WORDS[effort].label }))];
const KEEPS: readonly SelectOption<ReasoningKeep>[] = REASONING_KEEPS.map((keep) => ({ value: keep, label: REASONING_KEEP_WORDS[keep].label }));
const effort = computed(() => props.session.reasoning?.effort ?? 'default');
const keep = computed(() => props.session.reasoning?.keep ?? 'auto');
/** Whether the chat's model reasons: unknown (an automatic choice, the agent's own) counts as maybe. */
const reasons = computed(() => {
  const choice = props.session.model;
  if (choice === undefined || !('model' in choice)) { return true; }
  const info = chosenModel(choice, props.models);
  return info === undefined || info.capabilities.includes('reasoning');
});
function setReasoning(next: { effort?: ReasoningEffortChoice | 'default'; keep?: ReasoningKeep }): void {
  const e = next.effort ?? effort.value;
  const k = next.keep ?? keep.value;
  const reasoning: ChatReasoning = { ...(e === 'default' ? {} : { effort: e }), ...(k === 'auto' ? {} : { keep: k }) };
  emit('reasoning', Object.keys(reasoning).length === 0 ? null : reasoning);
}

const compacted = computed(() => (props.compaction === undefined ? undefined : inForce(props.compaction.compactions)));

/** The chat's instructions being edited, saved with Save (long text, so not on every key). */
const prompt = ref(props.session.instructions ?? '');
watch(() => props.session.instructions, (now) => { prompt.value = now ?? ''; });
const promptChanged = computed(() => prompt.value.trim() !== (props.session.instructions ?? '').trim());
function savePrompt(): void { emit('instructions', prompt.value.trim() === '' ? null : prompt.value); }

const agentChoices = computed<SelectOption<QualifiedName>[]>(() => agentOptions(props.agents, props.session.agent).map((a) => ({ value: a.fn, label: a.name })));
const agentAbout = computed(() => agentOptions(props.agents, props.session.agent)[0]?.description ?? '');
const model = computed(() => modelLabel(props.session.model, props.models));
/** The warning when this chat's model is deprecated (its provider no longer lists it). */
const deprecated = computed(() => { const choice = props.session.model; return choice !== undefined && 'model' in choice ? deprecatedText(chosenModel(choice, props.models)) : undefined; });

const PRIORITY: readonly SegmentOption<Priority>[] = PRIORITIES.map((p) => ({ value: p, label: humanize(p) }));

const DIFFS: readonly SegmentOption<DiffShow>[] = [{ value: 'open', label: 'Open' }, { value: 'collapsed', label: 'Collapsed' }, { value: 'summary', label: 'Summary only' }];

const NOTIFY: readonly SegmentOption<NotifyChoice>[] = [{ value: 'all', label: 'Every message' }, { value: 'replies', label: 'Replies to me' }, { value: 'none', label: 'Nothing' }];

const enabled = computed(() => new Set(props.session.systems === 'all' ? props.systems.map((s) => s.name) : props.session.systems));

function toggle(name: SystemName, on: boolean): void {
  const next = props.systems.map((s) => s.name).filter((n) => (n === name ? on : enabled.value.has(n)));
  emit('systems', next.length === props.systems.length ? 'all' : next);
}

/** Whether this chat uses an instance, from the chat as saved (no choice for the system: every one). */
function isOn(system: SystemName, name: InstanceName): boolean {
  const chosen = props.session.instances?.[system];
  return chosen === undefined || chosen.includes(name);
}

/**
 * Turn one instance of a system on or off in this chat. The last one on stays on (turning the system off is its own
 * switch); turning every one on clears the choice, so the agent asks again when several are connected.
 */
function toggleInstance(system: ChatCapabilities['systems'][number], name: InstanceName, on: boolean): void {
  const all = (system.instances ?? []).map((i) => i.name);
  const next = all.filter((n) => (n === name ? on : isOn(system.name, n)));
  if (next.length === 0) return;
  emit('instances', { [system.name]: next.length === all.length ? null : next });
}

/** Whether an instance's switch is the last one on (it can't be turned off). */
function lastOn(system: ChatCapabilities['systems'][number], name: InstanceName): boolean {
  const on = (system.instances ?? []).filter((i) => isOn(system.name, i.name));
  return on.length === 1 && on[0]?.name === name;
}

/** What an instance is, above its roots: an admin's description, else the machine it runs on (its roots are listed below). */
function aboutText(instance: ChatInstance): string {
  const fallback = instanceDescription({ machine: instance.machine, roots: instance.roots });
  return instance.description === fallback ? instanceDescription({ machine: instance.machine }) : instance.description;
}

/** What the chat's choice is for a fleet, in a line. */
function choiceLine(system: ChatCapabilities['systems'][number]): string {
  const instances = system.instances ?? [];
  const on = instances.filter((i) => isOn(system.name, i.name));
  if (on.length === instances.length) return 'All on: the agent asks you which to use when it needs this system.';
  return on.length === 1 ? `Only ${on[0]?.name ?? ''} is used here.` : `The agent picks among ${on.map((i) => i.name).join(' and ')}.`;
}
</script>

<template>
  <div class="settings" data-testid="session-settings">
    <SettingsSection v-if="sectionShows('look')" id="look" :label="words.look.label" :about="words.look.about" :open="opened.has('look')" @update:open="setOpen('look', $event)">
      <PolicySetting setting="detail" :policy="policy">
        <UiSelect :model-value="view.detail" :options="DETAILS" label="Detail" data-testid="view-detail" @update:model-value="emit('detail', $event)" />
        <p class="dim">{{ detailAbout }} In every chat, on all your devices.</p>
      </PolicySetting>
      <PolicySetting setting="diffs" :policy="policy">
        <span class="label">Show diffs</span>
        <UiSegmented class="fill" :model-value="view.diffs" :options="DIFFS" label="Show diffs" data-testid="view-diffs" @update:model-value="emit('diffs', $event)" />
        <p class="dim">How a file’s changes start in every chat. Opening or closing a card remembers it for that kind of card, on all your devices.</p>
      </PolicySetting>
    </SettingsSection>

    <SettingsSection v-if="sectionShows('model')" id="model" :label="words.model.label" :about="words.model.about" :open="opened.has('model')" @update:open="setOpen('model', $event)">
      <PolicySetting setting="model" :policy="policy">
        <span class="label">Model</span>
        <div class="model" data-testid="session-model">
          <span class="model-name">{{ model }}</span>
          <UiButton size="sm" icon="cpu" :disabled="isLocked('model')" data-testid="change-model" @click="emit('pickModel')">Change</UiButton>
        </div>
        <p class="dim">The agent answers with this model here. Budgets and an admin’s rules still apply.</p>
        <UiBanner v-if="deprecated" tone="warn" data-testid="session-model-deprecated">{{ deprecated }}</UiBanner>
      </PolicySetting>
      <PolicySetting setting="reasoningEffort" :policy="policy">
        <UiSelect :model-value="effort" :options="EFFORTS" label="Reasoning effort" :disabled="!reasons" data-testid="session-reasoning-effort" @update:model-value="setReasoning({ effort: $event })" />
        <p class="dim">{{ reasons ? (effort === 'default' ? 'How hard the model thinks before it answers: its own default.' : REASONING_EFFORT_WORDS[effort].about) : 'This model doesn’t reason, so there is nothing to set.' }}</p>
      </PolicySetting>
      <PolicySetting setting="reasoningKeep" :policy="policy">
        <UiSelect :model-value="keep" :options="KEEPS" label="Keep reasoning between turns" :disabled="!reasons" data-testid="session-reasoning-keep" @update:model-value="setReasoning({ keep: $event })" />
        <p class="dim">{{ REASONING_KEEP_WORDS[keep].about }} Only some models take this.</p>
      </PolicySetting>
    </SettingsSection>

    <SettingsSection v-if="sectionShows('agent')" id="agent" :label="words.agent.label" :about="words.agent.about" :open="opened.has('agent')" @update:open="setOpen('agent', $event)">
      <PolicySetting setting="agent" :policy="policy">
        <UiSelect
          :model-value="session.agent" :options="agentChoices" label="Who answers" data-testid="session-agent"
          @update:model-value="$event !== session.agent && emit('agent', $event)"
        />
        <p class="dim">{{ agentAbout === '' ? `${agent} answers in this chat.` : agentAbout }}</p>
      </PolicySetting>
      <PolicySetting setting="mode" :policy="policy">
        <div data-testid="session-prompt">
          <ChatModeSettings
            label="Chat mode" :value="session.mode" :choices="MODE_CHOICES" :defaults="defaultMode" :read="modeFrom" :busy="saving" testid="session-mode"
            @change="emit('mode', $event)"
          />
        </div>
      </PolicySetting>
      <PolicySetting setting="instructions" :policy="policy">
        <span class="label">Instructions for this chat</span>
        <UiTextarea v-model="prompt" label="Instructions for this chat" hide-label :rows="2" :max-rows="10" placeholder="Anything this chat’s agent should always do" data-testid="session-instructions" />
        <div v-if="promptChanged || session.instructions !== undefined" class="prompt-actions">
          <UiButton v-if="session.instructions !== undefined" size="sm" variant="ghost" :disabled="saving" data-testid="session-instructions-clear" @click="emit('instructions', null)">Remove</UiButton>
          <UiButton v-if="promptChanged" size="sm" variant="primary" :loading="saving" data-testid="session-instructions-save" @click="savePrompt">Save</UiButton>
        </div>
        <p class="dim">Sent with your next message in a hidden block (the message lists it), and again when they change. The agent’s own system prompt stays as it is.</p>
      </PolicySetting>
      <PolicySetting setting="contextor" :policy="policy">
        <ChatModeSettings
          label="Context" :value="session.contextor" :choices="CONTEXTOR_CHOICES" :defaults="defaultContextor" :read="contextorFrom" :busy="saving" testid="session-contextor"
          @change="emit('contextor', $event)"
        />
        <details class="try" data-testid="preview-details">
          <summary>What would a message get?</summary>
          <SelectionPreview :report="preview.report" :loading="preview.loading" :problem="preview.problem" @preview="emit('preview', $event)" />
        </details>
      </PolicySetting>
      <PolicySetting setting="citations" :policy="policy">
        <UiSwitch
          :model-value="session.citations === true" label="Use citations" :disabled="saving" data-testid="session-citations"
          description="The agent marks each claim with the tool result it came from: a numbered chip that shows the value and opens the result."
          @update:model-value="emit('citations', $event)"
        />
      </PolicySetting>
    </SettingsSection>

    <SettingsSection v-if="sectionShows('systems')" id="systems" :label="words.systems.label" :about="words.systems.about" :open="opened.has('systems')" @update:open="setOpen('systems', $event)">
      <PolicySetting setting="systems" :policy="policy">
        <p class="dim">Only these systems’ fns, context, mentions and hooks apply here.</p>
        <ul class="systems">
          <li v-for="system in systems" :key="system.name" class="system" :data-system="system.name">
            <span class="system-name">{{ system.name }}</span>
            <UiBadge :tone="system.status === 'connected' ? 'ok' : system.status === 'needs-config' ? 'warn' : 'neutral'">{{ humanize(system.status) }}</UiBadge>
            <UiSwitch :model-value="enabled.has(system.name)" :label="`Use ${system.name}`" hide-label :disabled="!system.enabled" @update:model-value="toggle(system.name, $event)" />
            <div v-if="system.instances && system.instances.length > 1 && enabled.has(system.name)" class="instances" :data-testid="`instances-${system.name}`">
              <p class="dim choice">{{ choiceLine(system) }}</p>
              <div v-for="instance in system.instances" :key="instance.name" class="instance" :data-instance="instance.name">
                <div class="instance-text">
                  <span class="instance-name">{{ instance.name }}</span>
                  <UiBadge :tone="instance.connected ? 'ok' : 'neutral'">{{ instance.connected ? 'Connected' : 'Away' }}</UiBadge>
                  <p class="instance-about">{{ aboutText(instance) }}</p>
                  <ul v-if="instance.roots.length > 0" class="roots">
                    <li v-for="root in instance.roots" :key="root.name" class="root">{{ rootLine(root) }}</li>
                  </ul>
                </div>
                <UiSwitch
                  :model-value="isOn(system.name, instance.name)" :label="`Use ${system.name} on ${instance.name}`" hide-label :disabled="lastOn(system, instance.name)"
                  :data-testid="`instance-${system.name}-${instance.name}`" @update:model-value="toggleInstance(system, instance.name, $event)"
                />
              </div>
            </div>
          </li>
          <li v-if="systems.length === 0" class="dim">No systems are connected.</li>
        </ul>
      </PolicySetting>
    </SettingsSection>

    <SettingsSection v-if="sectionShows('limits')" id="limits" :label="words.limits.label" :about="words.limits.about" :open="opened.has('limits')" @update:open="setOpen('limits', $event)">
      <PolicySetting v-if="priority" setting="priority" :policy="policy">
        <span class="label">Priority</span>
        <UiSegmented class="fill" :model-value="priority" :options="PRIORITY" label="Priority" data-testid="session-priority" @update:model-value="emit('priority', $event)" />
        <p class="dim">Busy hubs run urgent turns first. Rules an admin set may cap it.</p>
      </PolicySetting>
      <PolicySetting setting="cost" :policy="policy">
        <ChatCostSection :session="session.id" />
      </PolicySetting>
    </SettingsSection>

    <SettingsSection v-if="sectionShows('compaction')" id="compaction" :label="words.compaction.label" :about="words.compaction.about" :open="opened.has('compaction')" @update:open="setOpen('compaction', $event)">
      <PolicySetting setting="compaction" :policy="policy">
        <div class="section" data-testid="session-compaction">
          <div class="model">
            <span class="model-name">{{ compaction ? sizeText(compaction.tokens, compaction.window) : 'Reading…' }}</span>
            <UiButton size="sm" icon="layers" :loading="compacting" :disabled="running || compaction === undefined" data-testid="compact-now" @click="emit('compactNow')">Compact now</UiButton>
          </div>
          <p class="dim">
            {{ running ? 'The chat is answering: compact it once the answer finishes. ' : '' }}When the chat nears its model’s window, the model writes a summary of it and reads that in place of the earlier messages, which stay here and can be searched.{{ compacted ? ' It is compacted now.' : '' }}
          </p>
          <CompactionSettingsForm
            :value="session.compactionSettings" :resolved="compaction?.settings" :busy="saving" clear-label="Use your settings" testid="session-compaction-settings"
            @save="emit('compactionSettings', $event)"
          />
        </div>
      </PolicySetting>
    </SettingsSection>

    <SettingsSection v-if="sectionShows('sharing')" id="sharing" :label="words.sharing.label" :about="words.sharing.about" :open="opened.has('sharing')" @update:open="setOpen('sharing', $event)">
      <PolicySetting setting="notify" :policy="policy">
        <span class="label">Notify me about</span>
        <UiSegmented :model-value="notify" :options="NOTIFY" label="Notify me about" data-testid="session-notify" @update:model-value="emit('notify', $event)" />
      </PolicySetting>
      <PolicySetting setting="people" :policy="policy">
        <span class="label">People</span>
        <SessionPeople :participants="session.participants" :name-of="nameOf" :pro-note="false" />
      </PolicySetting>
    </SettingsSection>
  </div>
</template>

<style scoped>
.settings { display: grid; gap: 0; min-width: 0; }
.section { display: grid; gap: var(--space-2); }
.heading { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.dim { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
.prompt-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
.model { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-height: 40px; }
.model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--weight-medium); }
.systems { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.system { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: var(--space-3); min-height: 40px; }
.system-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.instances { grid-column: 1 / -1; display: grid; gap: var(--space-2); margin: 0 0 var(--space-2) var(--space-4); padding-left: var(--space-3); border-left: 2px solid var(--border); }
.choice { margin: 0; }
.instance { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: var(--space-3); }
.instance-text { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.instance-name { font-weight: var(--weight-strong); }
.instance-about { flex-basis: 100%; margin: 0; color: var(--text-dim); overflow-wrap: anywhere; }
.roots { flex-basis: 100%; margin: 0; padding-left: var(--space-4); color: var(--text-dim); font-family: var(--mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
.fill { width: 100%; }
.label { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.try { display: grid; gap: var(--space-3); }
.try > summary { color: var(--accent); font-size: var(--text-sm); font-weight: var(--weight-medium); cursor: pointer; }
.try[open] > summary { margin-bottom: var(--space-3); }
</style>
