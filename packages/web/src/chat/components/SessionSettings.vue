<script setup lang="ts">
/**
 * A chat's settings: who answers and with which model, how its prompt is made (the chat mode and the contextor,
 * each the agent's or this chat's own, and a dry run of what a message would get), its system prompt (the agent's
 * instructions, or this chat's own, as an A/B compare's "Keep its settings" may set), (the agent's own choice, or one model for this chat), how urgent its turns are (its priority, as the hub resolved it), how you hear
 * about it (every message, replies to you, nothing), which systems it uses (each with its status, names, switches
 * and badges in fixed columns; a system with several instances lists them under its switch, each with its own switch,
 * what it is and its roots, so the chat uses only the ones turned on), whether the agent cites its tool results ("Use citations"), how the chat looks to you
 * (group fn calls, on this device; hide reasoning and how diffs show, saved for you everywhere), and who is in it.
 * Changes save as they are made.
 */
import {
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
  /** How the chat looks to the person: grouping on this device, the rest saved for them on the hub. */
  view?: { readonly groupRuns: boolean; readonly hideReasoning: boolean; readonly diffs: DiffShow };
}>(), { view: () => ({ groupRuns: true, hideReasoning: false, diffs: 'collapsed' }), priority: undefined, agents: () => [], models: () => [], preview: () => ({ report: undefined, loading: false, problem: '' }), saving: false, compaction: undefined, compacting: false, running: false });
const emit = defineEmits<{
  notify: [choice: NotifyChoice]; systems: [systems: SystemName[] | 'all']; priority: [priority: Priority]; agent: [fn: QualifiedName];
  /** Which instances of a system this chat uses (`null`: no choice, every one on). */
  instances: [patch: SessionInstancesPatch];
  /** The person wants to change the model: the chat opens the model picker. */
  pickModel: [];
  /** This chat's chat mode or contextor; `null` goes back to the agent's. */
  mode: [mode: ChatModeConfig | null];
  contextor: [contextor: ContextorConfig | null];
  /** This chat's system prompt; `null` goes back to the agent's own instructions. */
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
  groupRuns: [on: boolean];
  hideReasoning: [on: boolean];
  diffs: [show: DiffShow];
}>();

const compacted = computed(() => (props.compaction === undefined ? undefined : inForce(props.compaction.compactions)));

/** The system prompt being edited, saved with Save (long text, so not on every key). */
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
    <section class="section">
      <h3 class="heading">Agent</h3>
      <UiSelect
        :model-value="session.agent" :options="agentChoices" label="Who answers" hide-label data-testid="session-agent"
        @update:model-value="$event !== session.agent && emit('agent', $event)"
      />
      <p class="dim">{{ agentAbout === '' ? `${agent} answers in this chat.` : agentAbout }}</p>
    </section>
    <section class="section">
      <h3 class="heading">Model</h3>
      <div class="model" data-testid="session-model">
        <span class="model-name">{{ model }}</span>
        <UiButton size="sm" icon="cpu" data-testid="change-model" @click="emit('pickModel')">Change</UiButton>
      </div>
      <p class="dim">The agent answers with this model here. Budgets and an admin's rules still apply.</p>
      <UiBanner v-if="deprecated" tone="warn" data-testid="session-model-deprecated">{{ deprecated }}</UiBanner>
    </section>
    <section class="section" data-testid="session-prompt">
      <h3 class="heading">Chat mode</h3>
      <ChatModeSettings
        label="Chat mode" :value="session.mode" :choices="MODE_CHOICES" :defaults="defaultMode" :read="modeFrom" :busy="saving" testid="session-mode"
        @change="emit('mode', $event)"
      />
    </section>
    <section class="section">
      <h3 class="heading">System prompt</h3>
      <UiTextarea v-model="prompt" label="System prompt" hide-label :rows="2" :max-rows="10" placeholder="The agent’s own instructions" data-testid="session-instructions" />
      <div v-if="promptChanged || session.instructions !== undefined" class="prompt-actions">
        <UiButton v-if="session.instructions !== undefined" size="sm" variant="ghost" :disabled="saving" data-testid="session-instructions-clear" @click="emit('instructions', null)">Use the agent’s</UiButton>
        <UiButton v-if="promptChanged" size="sm" variant="primary" :loading="saving" data-testid="session-instructions-save" @click="savePrompt">Save</UiButton>
      </div>
      <p class="dim">{{ session.instructions === undefined ? 'The agent answers with its own instructions. Write here to give this chat its own.' : 'This chat’s own prompt, instead of the agent’s instructions.' }}</p>
    </section>
    <section class="section">
      <h3 class="heading">Context</h3>
      <ChatModeSettings
        label="Contextor" :value="session.contextor" :choices="CONTEXTOR_CHOICES" :defaults="defaultContextor" :read="contextorFrom" :busy="saving" testid="session-contextor"
        @change="emit('contextor', $event)"
      />
      <details class="try" data-testid="preview-details">
        <summary>What would a message get?</summary>
        <SelectionPreview :report="preview.report" :loading="preview.loading" :problem="preview.problem" @preview="emit('preview', $event)" />
      </details>
    </section>
    <section class="section">
      <h3 class="heading">Citations</h3>
      <UiSwitch
        :model-value="session.citations === true" label="Use citations" :disabled="saving" data-testid="session-citations"
        description="The agent marks each claim with the tool result it came from: a numbered chip that shows the value and opens the result."
        @update:model-value="emit('citations', $event)"
      />
    </section>
    <section class="section" data-testid="session-view">
      <h3 class="heading">View</h3>
      <UiSwitch
        :model-value="view.groupRuns" label="Group fn calls" data-testid="view-group-runs"
        description="Fn calls in a row fold into one line you can open. On this device."
        @update:model-value="emit('groupRuns', $event)"
      />
      <UiSwitch
        :model-value="view.hideReasoning" label="Hide reasoning" data-testid="view-hide-reasoning"
        description="Leave out the model’s reasoning in every chat."
        @update:model-value="emit('hideReasoning', $event)"
      />
      <span class="label">Show diffs</span>
      <UiSegmented class="fill" :model-value="view.diffs" :options="DIFFS" label="Show diffs" data-testid="view-diffs" @update:model-value="emit('diffs', $event)" />
      <p class="dim">How a file’s changes start in every chat. Opening or closing a card remembers it for that kind of card, on all your devices.</p>
    </section>
    <section class="section" data-testid="session-compaction">
      <h3 class="heading">Compaction</h3>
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
    </section>
    <section v-if="priority" class="section">
      <h3 class="heading">Priority</h3>
      <UiSegmented class="fill" :model-value="priority" :options="PRIORITY" label="Priority" data-testid="session-priority" @update:model-value="emit('priority', $event)" />
      <p class="dim">Busy hubs run urgent turns first. Rules an admin set may cap it.</p>
    </section>
    <ChatCostSection :session="session.id" />
    <section class="section">
      <h3 class="heading">Notify me about</h3>
      <UiSegmented :model-value="notify" :options="NOTIFY" label="Notify me about" data-testid="session-notify" @update:model-value="emit('notify', $event)" />
    </section>
    <section class="section">
      <h3 class="heading">Systems</h3>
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
    </section>
    <section class="section">
      <h3 class="heading">People</h3>
      <SessionPeople :participants="session.participants" :name-of="nameOf" :pro-note="false" />
    </section>
  </div>
</template>

<style scoped>
.settings { display: grid; gap: var(--space-5); min-width: 0; }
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
