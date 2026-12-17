<script setup lang="ts">
/**
 * One question of a plan's outline: the question (indented under the option that raised it), who answers it, its
 * state, and its options as chips. Pressing a chip picks it or takes it back (several may be picked); the person's own
 * words go in the text area and are saved with Save. A ruled-out question is drawn greyed with why, and its reason can
 * be written in the person's own words. A question shown in full further up only points back to it. A first question
 * that options further down also raise names those options in one small line, each a link to its question.
 *
 * Its people-only notes show under it (`PlanQuestionNotes`: a recommendation, why it matters, pictures and files, a
 * before/after slider, each option's pros and cons). An open question offers the knob menu (more options, condense,
 * break it up, simpler words, research this more, not now / I don't know, recommend), a spinner while one runs, and
 * Undo for the last knob used on it; a parked question says so.
 */
import { planAnswered, type PlanAnswer, type PlanQuestion, type PlanReason, type QualifiedName, type QuestionNotes } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { UiBadge, UiButton, UiIcon, UiMenu, UiSpinner, UiTextarea, type MenuItem } from '../../../ui/index.ts';
import { hasQuestionNotes, knobMenu, lastKnob, optionNotes, parkedWords, type KnobMenuEntry } from '../../logic/plan-notes.ts';
import PlanQuestionNotes from './PlanQuestionNotes.vue';
import { ASKED_BY_WORDS, questionState, type OutlineRow } from '../../logic/plans.ts';

const props = withDefaults(defineProps<{
  row: OutlineRow;
  busy?: boolean;
  /** Offer "Plan deeper here" on it (a new pick leads to questions with no options yet). */
  deeper?: boolean;
  /** Whether planning deeper can be started from here. */
  canDeepen?: boolean;
  /** Its people-only notes, when it has any. */
  notes?: QuestionNotes | undefined;
  /** What a knob running on it is doing ("Condensing…"), while one runs. */
  knobbing?: string | undefined;
  /** Whether knobs are offered (the plan's own viewer). */
  knobs?: boolean;
}>(), { busy: false, deeper: false, canDeepen: true, notes: undefined, knobbing: undefined, knobs: true });
const emit = defineEmits<{ answer: [answer: PlanAnswer]; reason: [reason: PlanReason]; deeper: [under: QualifiedName]; jump: [name: QualifiedName]; knob: [entry: KnobMenuEntry]; undo: [] }>();

const question = computed<PlanQuestion>(() => props.row.question);
const state = computed(() => questionState(question.value, props.row.live));
const out = computed(() => !props.row.live || question.value.status === 'not_applicable');
const known = computed(() => question.value.known === true);
const text = ref(question.value.text ?? '');
const reason = ref(question.value.statusReason ?? '');
const editingReason = ref(false);
watch(() => question.value.text, (next) => { text.value = next ?? ''; });
watch(() => question.value.statusReason, (next) => { reason.value = next ?? ''; });
const textChanged = computed(() => text.value.trim() !== (question.value.text ?? '').trim());
const unplanned = computed(() => !question.value.planned && !planAnswered(question.value));
const parked = computed(() => parkedWords(question.value.parked));
/** The knobs it offers: an open question of the plan's own, not answered yet. */
const menu = computed(() => (props.knobs && !out.value && !known.value && !planAnswered(question.value) ? knobMenu(question.value) : []));
const menuItems = computed<MenuItem<string>[]>(() => menu.value.map((entry) => ({ value: entry.id, label: entry.label, icon: entry.icon })));
const undo = computed(() => (props.knobs ? lastKnob(props.notes) : undefined));
const showNotes = computed(() => props.notes !== undefined && !out.value && (hasQuestionNotes(props.notes) || question.value.options.some((option) => optionNotes(props.notes, option.id) !== undefined)));

function chooseKnob(id: string): void {
  const entry = menu.value.find((one) => one.id === id);
  if (entry !== undefined) emit('knob', entry);
}

function toggle(id: string): void {
  if (out.value || known.value) return;
  const picked = question.value.picked.includes(id) ? question.value.picked.filter((one) => one !== id) : [...question.value.picked, id];
  emit('answer', { question: question.value.name, picked, ...(text.value.trim() === '' ? {} : { text: text.value.trim() }) });
}

function saveText(): void {
  emit('answer', { question: question.value.name, picked: [...question.value.picked], ...(text.value.trim() === '' ? {} : { text: text.value.trim() }) });
}

function saveReason(): void {
  const words = reason.value.trim();
  if (words === '') return;
  emit('reason', { question: question.value.name, reason: words });
  editingReason.value = false;
}
</script>

<template>
  <li
    class="plan-q" :class="{ out, repeat: row.repeat }" :style="{ '--indent': String(Math.min(row.indent, 6)) }"
    data-testid="plan-question" :data-question="question.name" :data-state="state.label"
  >
    <div v-if="row.repeat" class="again">
      <span v-if="row.via" class="via">{{ row.via }} →</span>
      <button type="button" class="link" data-testid="plan-question-jump" @click="emit('jump', question.name)">{{ question.question }}</button>
      <span class="faint">(shown above)</span>
    </div>
    <template v-else>
      <div class="head">
        <span v-if="row.via" class="via" :title="`Raised by choosing “${row.via}”`">{{ row.via }} →</span>
        <h3 :id="`q-${question.name}`" class="words">{{ question.question }}</h3>
      </div>
      <p v-if="row.alsoRaisedBy !== undefined && row.alsoRaisedBy.length > 0" class="also faint" data-testid="plan-question-also">
        Also raised by
        <template v-for="(raiser, index) in row.alsoRaisedBy" :key="`${raiser.question.name}-${raiser.via}`">
          <span v-if="index > 0">, </span>
          <button
            type="button" class="link" data-testid="plan-question-also-jump" :title="`Choosing “${raiser.via}” for “${raiser.question.question}”`"
            @click="emit('jump', raiser.question.name)"
          >
            “{{ raiser.via }}”
          </button>
        </template>
      </p>
      <div class="facts">
        <UiBadge :tone="state.tone" data-testid="plan-question-state">{{ state.label }}</UiBadge>
        <span v-if="question.askedBy" class="faint">{{ ASKED_BY_WORDS[question.askedBy] ?? question.askedBy }}</span>
        <UiBadge v-if="parked" tone="warn" data-testid="plan-question-parked" :title="notes?.parked?.note">{{ parked }}</UiBadge>
        <RouterLink class="faint item-link" :to="links.contextItem(question.name)" data-testid="plan-question-item" :title="`Open ${question.name} on its context page to edit it`">
          <UiIcon name="edit" :size="12" /> Context item
        </RouterLink>
        <span class="knob-bar">
          <span v-if="knobbing" class="knobbing" role="status" data-testid="plan-knob-busy"><UiSpinner :size="12" /> {{ knobbing }}</span>
          <template v-else>
            <button v-if="undo" type="button" class="link small" data-testid="plan-knob-undo" :title="`Put the question back as it was before`" @click="emit('undo')">
              <UiIcon name="undo" :size="12" /> {{ undo.label }}
            </button>
            <UiMenu v-if="menuItems.length > 0" :items="menuItems" :label="`Change “${question.question}”`" @select="chooseKnob">
              <template #opener="{ toggle: openMenu, attrs }">
                <button type="button" class="knob-open" v-bind="attrs" :disabled="busy" data-testid="plan-knob-menu" @click="openMenu">
                  <UiIcon name="sparkles" :size="12" /> Change
                </button>
              </template>
            </UiMenu>
          </template>
        </span>
      </div>
      <p v-if="out" class="reason" data-testid="plan-question-reason">
        <template v-if="!editingReason">
          <span>{{ question.statusReason ?? 'Ruled out' }}</span>
          <button type="button" class="link" data-testid="plan-reason-edit" @click="editingReason = true">Edit reason</button>
        </template>
      </p>
      <div v-if="out && editingReason" class="reason-edit">
        <UiTextarea v-model="reason" label="Why it doesn't apply" :rows="2" data-testid="plan-reason-text" />
        <div class="row-actions">
          <UiButton size="sm" variant="ghost" @click="editingReason = false">Cancel</UiButton>
          <UiButton size="sm" :loading="busy" data-testid="plan-reason-save" @click="saveReason">Save reason</UiButton>
        </div>
      </div>
      <p v-if="known" class="faint">Answered in context before this plan; change it on its context page.</p>
      <div v-if="question.options.length > 0" class="chips" role="group" :aria-label="`Options for ${question.question}`">
        <button
          v-for="option in question.options" :key="option.id" type="button" class="chip"
          :class="{ picked: question.picked.includes(option.id) }" :aria-pressed="question.picked.includes(option.id) ? 'true' : 'false'"
          :disabled="out || known || busy" :title="option.detail" data-testid="plan-option" :data-option="option.id" @click="toggle(option.id)"
        >
          <UiIcon v-if="question.picked.includes(option.id)" name="check" :size="12" />{{ option.label }}
        </button>
      </div>
      <p v-else-if="unplanned" class="faint">No options yet: planning deeper writes them.</p>
      <PlanQuestionNotes v-if="showNotes && notes" :question="question" :notes="notes" />
      <div v-if="!out && !known" class="own">
        <UiTextarea v-model="text" label="Your own detail" placeholder="Anything the options leave out" :rows="1" :max-rows="6" :disabled="busy" data-testid="plan-question-text" />
        <div class="row-actions">
          <UiButton v-if="deeper && canDeepen" size="sm" variant="ghost" icon="tree" data-testid="plan-deeper-here" @click="emit('deeper', question.name)">Plan deeper here</UiButton>
          <UiButton v-else-if="unplanned && canDeepen" size="sm" variant="ghost" icon="tree" data-testid="plan-deeper-here" @click="emit('deeper', question.name)">Write its options</UiButton>
          <UiButton v-if="textChanged" size="sm" :loading="busy" data-testid="plan-question-save" @click="saveText">Save</UiButton>
        </div>
      </div>
    </template>
  </li>
</template>

<style scoped>
.plan-q {
  display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3) var(--space-3) var(--space-3) calc(var(--space-3) + var(--indent) * 14px);
  border-left: 3px solid transparent;
}
.plan-q + .plan-q { border-top: 1px solid var(--border); }
.plan-q.out { opacity: 0.62; background: var(--surface-2); }
.plan-q.out .words { text-decoration: line-through; text-decoration-color: var(--text-faint); }
.plan-q:not(.out):not(.repeat):has(.chip.picked) { border-left-color: var(--ok); }
.head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); min-width: 0; }
.words { margin: 0; font-size: var(--text-md); font-weight: var(--weight-medium); line-height: 1.35; overflow-wrap: anywhere; }
.via { color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; }
.facts { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); }
.knob-bar { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-left: auto; }
.knobbing { display: inline-flex; align-items: center; gap: 4px; color: var(--text-dim); font-size: var(--text-xs); }
.knob-open {
  display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 2px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-full);
  background: var(--surface); color: var(--text-dim); font-size: var(--text-xs); cursor: pointer;
}
.knob-open:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.knob-open:focus-visible { outline: none; box-shadow: var(--ring); }
.link.small { display: inline-flex; align-items: center; gap: 4px; font-size: var(--text-xs); }
.faint { margin: 0; color: var(--text-faint); font-size: var(--text-xs); }
.item-link { display: inline-flex; align-items: center; gap: 4px; text-decoration: none; }
.item-link:hover { color: var(--accent); }
.reason { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; color: var(--text-dim); font-size: var(--text-sm); font-style: italic; }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; min-height: 32px; padding: 4px 12px; border: 1px solid var(--border-strong, var(--border));
  border-radius: var(--radius-full); background: var(--surface); color: var(--text); font-size: var(--text-sm); text-align: left; overflow-wrap: anywhere; cursor: pointer;
  transition: background var(--fast) var(--ease), border-color var(--fast) var(--ease);
}
.chip:hover:not(:disabled) { border-color: var(--accent); }
.chip:focus-visible { outline: none; box-shadow: var(--ring); }
.chip.picked { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: var(--weight-medium); }
.chip:disabled { cursor: default; }
.own, .reason-edit { display: grid; gap: var(--space-2); min-width: 0; }
.row-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
.row-actions:empty { display: none; }
.again { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); font-size: var(--text-sm); }
.also { overflow-wrap: anywhere; }
.also .link { font-size: var(--text-xs); }
.link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--text-sm); text-align: left; cursor: pointer; }
.link:hover { text-decoration: underline; }
</style>
