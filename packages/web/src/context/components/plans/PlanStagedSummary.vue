<script setup lang="ts">
/**
 * What a plan's research found, under the plan: each staged item still waiting with how it compares with context (new,
 * updates, conflicts, already known), the item it matched, and where it came from (a web page's host, a file and its
 * lines); and the research runs with how each ended. Approving them comes with the plan's approval.
 */
import { formatCost, type ContextPlan, type PlanStaged, type Provenance } from '@fnloom/core';
import { computed } from 'vue';
import { UiBadge } from '../../../ui/index.ts';

const props = defineProps<{ plan: ContextPlan }>();

const CLASS_WORDS = { new: 'New', updates: 'Updates', conflicts: 'Conflicts', duplicate: 'Already known' } as const satisfies Record<PlanStaged['class'], string>;
const waiting = computed(() => props.plan.staged.filter((one) => one.state === 'staged'));

/** A source in a few words: a page's host, a file's path and lines, a fn, an item, a person. */
function sourceWords(source: Provenance): string {
  switch (source.type) {
    case 'url': try { return new URL(source.url).host; } catch { return source.url; }
    case 'file': return `${source.path}${source.lines === undefined ? '' : `:${String(source.lines[0])}-${String(source.lines[1])}`}`;
    case 'fn': return source.fn;
    case 'context': return source.name;
    case 'person': return 'a person';
  }
}
</script>

<template>
  <section v-if="plan.staged.length > 0 || plan.research.length > 0" class="found" data-testid="plan-staged">
    <h3 class="title">Context found <span class="count">{{ waiting.length }} waiting for approval</span></h3>
    <ul class="items">
      <li v-for="one in waiting" :key="one.name" class="item" :data-class="one.class" data-testid="plan-staged-item">
        <div class="line"><UiBadge :tone="one.class === 'new' ? 'ok' : one.class === 'conflicts' ? 'danger' : one.class === 'updates' ? 'warn' : 'neutral'">{{ CLASS_WORDS[one.class] }}</UiBadge><span class="name">{{ one.title }}</span></div>
        <p v-if="one.matches[0]" class="match">Matches {{ one.matches[0].name }}</p>
        <p class="sources">From {{ one.sources.map(sourceWords).join(', ') }}</p>
      </li>
    </ul>
    <ul class="runs">
      <li v-for="one in plan.research" :key="one.run" class="run">Research {{ one.status }}<template v-if="one.stop"> ({{ one.stop }})</template> · {{ formatCost(one.cost) }}<template v-if="one.questions.length > 0"> · {{ one.questions.length }} question{{ one.questions.length === 1 ? '' : 's' }} added</template></li>
    </ul>
  </section>
</template>

<style scoped>
.found { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.title { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); margin: 0; font-size: var(--text-md); }
.count { color: var(--text-dim); font-size: var(--text-sm); font-weight: normal; }
.items, .runs { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.item { display: grid; gap: 2px; min-width: 0; padding-bottom: var(--space-2); border-bottom: 1px solid var(--border); }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.name { font-size: var(--text-sm); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.match, .sources, .run { margin: 0; color: var(--text-dim); font-size: var(--text-xs); overflow-wrap: anywhere; }
</style>
