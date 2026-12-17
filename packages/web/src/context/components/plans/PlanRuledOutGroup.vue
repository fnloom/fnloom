<script setup lang="ts">
/**
 * The questions a pick ruled out, as one collapsed row of the outline: "4 questions ruled out by your pick “Mixed”".
 * Opened, it lists them compactly (each under the option it hung from, struck through, no option chips), each with
 * its reason when the person wrote their own and an "Edit reason" link, and "Take back my pick", which clears the
 * question's picks so they all come back into play.
 */
import type { PlanAnswer, PlanReason, QualifiedName } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiButton, UiIcon, UiTextarea } from '../../../ui/index.ts';
import { ruledOutLine, type OutlineItem } from '../../logic/plans.ts';

const props = withDefaults(defineProps<{ group: Extract<OutlineItem, { kind: 'ruled-out' }>; busy?: boolean }>(), { busy: false });
const emit = defineEmits<{ answer: [answer: PlanAnswer]; reason: [reason: PlanReason]; jump: [name: QualifiedName] }>();

const open = ref(false);
const line = computed(() => ruledOutLine(props.group.count, props.group.picks));
const base = computed(() => props.group.rows[0]?.indent ?? 0);
const editing = ref<QualifiedName | undefined>(undefined);
const reason = ref('');

function edit(name: QualifiedName, words: string | undefined): void {
  editing.value = name;
  reason.value = words ?? '';
}

function saveReason(): void {
  const words = reason.value.trim();
  if (editing.value === undefined || words === '') return;
  emit('reason', { question: editing.value, reason: words });
  editing.value = undefined;
}

function takeBack(): void {
  const by = props.group.by;
  emit('answer', { question: by.name, picked: [], ...(by.text === undefined || by.text.trim() === '' ? {} : { text: by.text.trim() }) });
}
</script>

<template>
  <li class="ruled" :class="{ open }" :style="{ '--indent': String(Math.min(group.indent, 6)) }" data-testid="plan-ruled-out" :data-by="group.by.name">
    <button type="button" class="toggle" :aria-expanded="open ? 'true' : 'false'" data-testid="plan-ruled-out-toggle" @click="open = !open">
      <UiIcon :name="open ? 'chevron-down' : 'chevron-right'" :size="14" />
      <span class="line">{{ line }}</span>
    </button>
    <div v-if="open" class="body">
      <ul class="list">
        <li
          v-for="(row, index) in group.rows" :key="`${row.question.name}-${index}`" class="item" :style="{ '--depth': String(Math.min(row.indent - base, 4)) }"
          data-testid="plan-ruled-out-question" :data-question="row.question.name"
        >
          <p class="words">
            <span v-if="row.via" class="via">{{ row.via }} →</span>
            <button v-if="row.repeat" type="button" class="link" @click="emit('jump', row.question.name)">{{ row.question.question }}</button>
            <s v-else>{{ row.question.question }}</s>
            <span v-if="row.repeat" class="faint">(shown above)</span>
          </p>
          <p v-if="!row.repeat && row.question.reasonEdited === true && row.question.statusReason" class="reason" data-testid="plan-question-reason">{{ row.question.statusReason }}</p>
          <button
            v-if="!row.repeat && editing !== row.question.name" type="button" class="link small" data-testid="plan-reason-edit"
            @click="edit(row.question.name, row.question.statusReason)"
          >
            Edit reason
          </button>
          <div v-if="editing === row.question.name" class="reason-edit">
            <UiTextarea v-model="reason" label="Why it doesn't apply" :rows="2" data-testid="plan-reason-text" />
            <div class="row-actions">
              <UiButton size="sm" variant="ghost" @click="editing = undefined">Cancel</UiButton>
              <UiButton size="sm" :loading="busy" data-testid="plan-reason-save" @click="saveReason">Save reason</UiButton>
            </div>
          </div>
        </li>
      </ul>
      <div class="row-actions">
        <UiButton size="sm" variant="ghost" icon="undo" :loading="busy" data-testid="plan-ruled-out-undo" @click="takeBack">
          {{ group.picks.length > 1 ? 'Take back my picks' : 'Take back my pick' }}
        </UiButton>
      </div>
    </div>
  </li>
</template>

<style scoped>
.ruled {
  display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-2) var(--space-3) var(--space-2) calc(var(--space-3) + var(--indent) * 14px);
  background: var(--surface-2); border-top: 1px solid var(--border); border-bottom: 1px solid var(--border);
}
.ruled:first-child, .ruled + .ruled { border-top: 0; }
.ruled:last-child { border-bottom: 0; }
.toggle {
  display: flex; align-items: flex-start; gap: var(--space-2); width: 100%; min-height: 32px; padding: 4px 0; border: 0; background: none;
  color: var(--text-dim); font: inherit; font-size: var(--text-sm); text-align: left; cursor: pointer;
}
.toggle :deep(svg) { flex: none; margin-top: 3px; }
.toggle:hover { color: var(--text); }
.toggle:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-sm, 4px); }
.line { min-width: 0; overflow-wrap: anywhere; }
.body { display: grid; gap: var(--space-2); min-width: 0; padding-left: 22px; }
.list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.item { display: grid; gap: 2px; min-width: 0; padding-left: calc(var(--depth) * 12px); }
.words { margin: 0; color: var(--text-faint); font-size: var(--text-sm); line-height: 1.35; overflow-wrap: anywhere; }
.words s { text-decoration-color: var(--text-faint); }
.via { margin-right: 4px; font-size: var(--text-xs); }
.faint { margin-left: 4px; color: var(--text-faint); font-size: var(--text-xs); }
.reason { margin: 0; color: var(--text-dim); font-size: var(--text-xs); font-style: italic; overflow-wrap: anywhere; }
.reason-edit { display: grid; gap: var(--space-2); min-width: 0; }
.row-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
.link { justify-self: start; padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--text-sm); text-align: left; cursor: pointer; }
.link.small { font-size: var(--text-xs); }
.link:hover { text-decoration: underline; }
</style>
