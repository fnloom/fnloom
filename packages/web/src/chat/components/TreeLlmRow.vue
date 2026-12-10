<script setup lang="ts">
/**
 * One model call in a turn's tree: one agent step, with its tries folded in. The row names the model, how the step's
 * last try ended and what every try cost ("done · attempts: 3 (2 failed) · $0.07"). A failed or stopped try says why
 * ("429 · rate limited · retrying in 12s", "stopped · a newer message took over"); the tries before the last open
 * under the row, each with its reason and the provider's words. The model reads by its friendly name ("Auto → Nemotron"
 * for a router's pick), its id on hover. Clicking the model opens the call.
 */
import type { LlmInteractionId, TreeLlmCall } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiIcon } from '../../ui/index.ts';
import { formatCost } from '../logic/format.ts';
import { attemptsText, tryReason } from '../logic/inspect.ts';
import ModelName from './ModelName.vue';

const props = defineProps<{ call: TreeLlmCall }>();
const emit = defineEmits<{ llm: [id: LlmInteractionId] }>();

const open = ref(false);
const tries = computed(() => props.call.attempts ?? []);
const attempts = computed(() => attemptsText(props.call));
const reason = computed(() => tryReason(props.call));
const expandable = computed(() => tries.value.length > 0 || (props.call.error !== undefined && props.call.status !== 'done'));
</script>

<template>
  <li class="llm" data-testid="tree-llm-row" :data-status="call.status">
    <div class="row">
      <button type="button" class="llm-button" data-testid="tree-llm" @click="emit('llm', call.id)">
        <UiIcon name="sparkles" :size="13" />
        <ModelName class="label" :model="call.model" :routed-to="call.routedTo" />
        <span class="stats">
          <span :class="`status-${call.status}`">{{ call.status }}</span>
          <span v-if="attempts !== ''" class="attempts" data-testid="tree-llm-attempts">{{ attempts }}</span>
          <span>{{ formatCost(call.cost) }}</span>
        </span>
      </button>
      <button
        v-if="expandable" type="button" class="why-toggle" :aria-expanded="open ? 'true' : 'false'" :aria-label="open ? 'Hide why' : 'Show why'"
        data-testid="tree-llm-why-toggle" @click="open = !open"
      >
        <UiIcon :name="open ? 'chevron-down' : 'chevron-right'" :size="13" />
      </button>
    </div>
    <p v-if="reason !== ''" class="reason" data-testid="tree-llm-reason">{{ reason }}</p>
    <ol v-if="open && expandable" class="tries" data-testid="tree-llm-tries">
      <li v-for="(one, index) in tries" :key="one.id" class="try">
        <button type="button" class="try-button" @click="emit('llm', one.id)">
          <span class="n">Try {{ index + 1 }}</span>
          <span :class="`status-${one.status}`">{{ one.status }}</span>
          <span v-if="tryReason(one) !== ''" class="try-reason">{{ tryReason(one) }}</span>
          <span class="cost">{{ formatCost(one.cost) }}</span>
        </button>
        <p v-if="one.error !== undefined && one.error !== ''" class="words">{{ one.error }}</p>
      </li>
      <li v-if="call.status !== 'done' && call.error !== undefined" class="try">
        <span class="n">Try {{ tries.length + 1 }}</span>
        <p class="words">{{ call.error }}</p>
      </li>
    </ol>
  </li>
</template>

<style scoped>
.llm { list-style: none; min-width: 0; }
.row { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.llm-button {
  display: flex; align-items: center; gap: var(--space-2); flex: 1; min-width: 0; min-height: 36px; padding: 0 var(--space-2);
  border: 0; border-radius: var(--radius); background: transparent; color: var(--text-dim); text-align: left; font-size: var(--text-sm);
}
.llm-button:hover, .try-button:hover, .why-toggle:hover { background: var(--surface-2); }
.llm-button:focus-visible, .try-button:focus-visible, .why-toggle:focus-visible { outline: none; box-shadow: var(--ring); }
.label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); font-size: var(--text-xs); }
.stats { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); flex: none; color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.status-failed { color: var(--danger); }
.status-aborted { color: var(--warn); }
.attempts { color: var(--warn); }
.why-toggle { display: grid; place-items: center; flex: none; width: 24px; height: 24px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-faint); }
.reason { margin: 0 0 var(--space-1) calc(var(--space-2) + 13px + var(--space-2)); color: var(--text-faint); font-size: var(--text-xs); overflow-wrap: anywhere; }
.tries { display: grid; gap: 2px; margin: 0 0 var(--space-2) var(--space-4); padding: 0 0 0 var(--space-2); border-left: 1px dashed var(--border); }
.try { list-style: none; min-width: 0; font-size: var(--text-xs); color: var(--text-dim); }
.try-button {
  display: flex; align-items: center; gap: var(--space-2); width: 100%; min-height: 28px; padding: 0 var(--space-2);
  border: 0; border-radius: var(--radius-sm); background: transparent; color: inherit; text-align: left; font-size: var(--text-xs);
}
.n { flex: none; font-weight: var(--weight-medium); }
.try-reason { flex: 1; min-width: 0; color: var(--text-faint); }
.cost { flex: none; margin-left: auto; color: var(--text-faint); font-variant-numeric: tabular-nums; }
.words { margin: 0 0 var(--space-1) var(--space-2); color: var(--text-faint); font-family: var(--mono); font-size: var(--text-2xs, var(--text-xs)); overflow-wrap: anywhere; white-space: pre-wrap; }
</style>
