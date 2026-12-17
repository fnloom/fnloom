<script setup lang="ts">
/**
 * A plan's Staged context tab: what its research found and staged, waiting for the person, in sections New / Updates /
 * Conflicts / Duplicates. Each row has a tick, its title and text, its sources as chips (a page's host, a file and its
 * lines), the items it matched, and for an update or a conflict the choice Keep old / Use new / Keep both (Keep old by
 * default). A row a re-check flagged (its source or class changed since it was staged) says so with the diff, and is
 * approved as it is now when ticked again. The footer approves the ticked items, every new one, or every one with its
 * default; the approval runs as the person's own run (`hub/ctx_plan_approve`, undone with its turn). Items already
 * decided are listed below, each with what became of it.
 */
import { Json, PlanApproveResult, type PlanApproveArgs, type PlanApproveChoice, type PlanRechecked, type PlanStaged, type QualifiedName, type RunId } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { computed, onBeforeUnmount, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStores } from '../../../state/stores.ts';
import { PersonRuns, runsDeps } from '../../../system-pages/runs.ts';
import { UiBadge, UiBanner, UiButton, UiEmpty, UiSegmented } from '../../../ui/index.ts';
import {
  approvedLine, approveSelected, asksChoice, decidedStaged, provenanceChip, STAGED_CHOICE_OPTIONS, STAGED_STATE_WORDS, stagedSections,
} from '../../logic/plans.ts';

const props = defineProps<{ run: RunId; staged: readonly PlanStaged[] }>();
const emit = defineEmits<{ approved: [] }>();

const { chat, context, toasts } = useStores();
const runs = new PersonRuns(runsDeps(chat));
onBeforeUnmount(() => { runs.close(); });

const sections = computed(() => stagedSections({ staged: props.staged }));
const decided = computed(() => decidedStaged({ staged: props.staged }));
const ticked = ref<ReadonlySet<QualifiedName>>(new Set());
const choices = ref<ReadonlyMap<QualifiedName, 'keep_old' | 'use_new' | 'keep_both'>>(new Map());
/** The last approval's re-checks, by item (their diffs; the plan keeps only the flag). */
const rechecked = ref<ReadonlyMap<QualifiedName, PlanRechecked>>(new Map());
const busy = ref<'' | 'selected' | 'new' | 'all'>('');
const waiting = computed(() => sections.value.reduce((sum, section) => sum + section.items.length, 0));
const newCount = computed(() => sections.value.find((section) => section.kind === 'new')?.items.length ?? 0);

function tick(name: QualifiedName, on: boolean): void {
  const next = new Set(ticked.value);
  if (on) next.add(name); else next.delete(name);
  ticked.value = next;
}

function onTick(name: QualifiedName, event: Event): void {
  if (event.target instanceof HTMLInputElement) tick(name, event.target.checked);
}

function choose(name: QualifiedName, choice: 'keep_old' | 'use_new' | 'keep_both'): void {
  choices.value = new Map([...choices.value, [name, choice]]);
}

/** A flagged item: by the last approval (with its diff), or by the plan's own mark. */
function flagged(item: PlanStaged): PlanRechecked | undefined {
  const known = rechecked.value.get(item.name);
  if (known !== undefined) return known.applied ? undefined : known;
  return item.recheck?.changed === true ? { name: item.name, changed: true, applied: false } : undefined;
}

async function approve(kind: 'selected' | 'new' | 'all'): Promise<void> {
  if (busy.value !== '') return;
  const confirm = props.staged.filter((item) => flagged(item) !== undefined).map((item) => item.name);
  const picked = new Map<QualifiedName, PlanApproveChoice>(choices.value);
  const args: PlanApproveArgs = kind === 'selected' ? approveSelected(props.run, { staged: props.staged }, ticked.value, picked, confirm) : { run: props.run, all: kind };
  if (kind === 'selected' && (args.items ?? []).length === 0) return;
  busy.value = kind;
  try {
    const outcome = await runs.run(hub.fns.ctx_plan_approve.name, Json.parse(args));
    if (!outcome.ok) { toasts.error("Couldn't approve the plan", outcome.problem); return; }
    const result = PlanApproveResult.safeParse(outcome.output);
    if (!result.success) { toasts.error("Couldn't read what the approval did"); return; }
    rechecked.value = new Map(result.data.rechecked.map((one) => [one.name, one]));
    ticked.value = new Set([...ticked.value].filter((name) => result.data.rechecked.some((one) => one.name === name && !one.applied)));
    toasts.ok('Plan approved', approvedLine(result.data));
    await context.plans.show(props.run);
    emit('approved');
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <div class="staged" data-testid="plan-staged">
    <UiEmpty v-if="staged.length === 0" icon="search" title="Nothing staged yet" body="Research on this plan stages the context it finds here, for you to approve." data-testid="plan-staged-empty" />
    <template v-else>
      <p v-if="waiting === 0" class="hint" data-testid="plan-staged-done">Everything staged has been decided.</p>
      <section v-for="section in sections" :key="section.kind" class="section" :data-testid="`plan-staged-${section.kind}`">
        <header class="head"><h3>{{ section.title }} <span class="count">{{ section.items.length }}</span></h3><span class="hint">{{ section.hint }}</span></header>
        <ul class="rows">
          <li v-for="item in section.items" :key="item.name" class="row" data-testid="plan-staged-item" :data-name="item.name" :data-class="item.class">
            <label class="tick">
              <input type="checkbox" :checked="ticked.has(item.name)" :aria-label="`Approve ${item.title}`" data-testid="plan-staged-tick" @change="onTick(item.name, $event)" />
              <span class="title">{{ item.title }}</span>
            </label>
            <UiBanner v-if="flagged(item)" tone="warn" icon="warning" class="flag" data-testid="plan-staged-recheck">
              Re-checked: {{ flagged(item)?.class === undefined ? 'its source changed since it was staged' : `it now ${flagged(item)?.class === 'new' ? 'is new' : `reads as ${flagged(item)?.class}`}` }}. Tick it and approve again to add it as it is now.
              <pre v-if="flagged(item)?.diff" class="diff" data-testid="plan-staged-diff">{{ flagged(item)?.diff }}</pre>
            </UiBanner>
            <div class="chips">
              <template v-for="(source, index) in item.sources" :key="index">
                <a v-if="provenanceChip(source).href" class="chip" :href="provenanceChip(source).href" :title="provenanceChip(source).title" target="_blank" rel="noopener noreferrer" data-testid="plan-staged-source">{{ provenanceChip(source).label }}</a>
                <span v-else class="chip" :title="provenanceChip(source).title" data-testid="plan-staged-source">{{ provenanceChip(source).label }}</span>
              </template>
              <RouterLink v-for="match in item.matches" :key="match.name" class="chip match" :to="links.contextItem(match.name)" :title="match.reason ?? `Matches ${match.name}`" data-testid="plan-staged-match">
                {{ match.class === 'duplicate' ? 'same as' : match.class === 'updates' ? 'updates' : 'conflicts with' }} {{ match.name }}
              </RouterLink>
            </div>
            <UiSegmented
              v-if="asksChoice(item)" :model-value="choices.get(item.name) ?? 'keep_old'" :options="STAGED_CHOICE_OPTIONS" :label="`What to do with ${item.title}`"
              class="choice" data-testid="plan-staged-choice" @update:model-value="choose(item.name, $event)"
            />
          </li>
        </ul>
      </section>
      <section v-if="decided.length > 0" class="section" data-testid="plan-staged-decided">
        <header class="head"><h3>Decided <span class="count">{{ decided.length }}</span></h3></header>
        <ul class="rows">
          <li v-for="item in decided" :key="item.name" class="row decided" data-testid="plan-staged-decided-item" :data-state="item.state">
            <RouterLink class="title" :to="links.contextItem(item.name)">{{ item.title }}</RouterLink>
            <UiBadge :tone="item.state === 'discarded' || item.state === 'kept_old' ? 'neutral' : item.state === 'pending_group' ? 'warn' : 'ok'">{{ STAGED_STATE_WORDS[item.state] }}</UiBadge>
          </li>
        </ul>
      </section>
    </template>
  </div>
  <div v-if="waiting > 0" class="actions" data-testid="plan-staged-actions">
    <UiButton variant="primary" icon="check" :disabled="ticked.size === 0" :loading="busy === 'selected'" data-testid="plan-approve-selected" @click="approve('selected')">
      Approve selected{{ ticked.size > 0 ? ` (${ticked.size})` : '' }}
    </UiButton>
    <UiButton :disabled="newCount === 0" :loading="busy === 'new'" data-testid="plan-approve-new" @click="approve('new')">Approve all new</UiButton>
    <UiButton variant="ghost" :loading="busy === 'all'" title="Every item with its default: new added, updates and conflicts keep the old item, duplicates dropped" data-testid="plan-approve-all" @click="approve('all')">Approve all</UiButton>
  </div>
</template>

<style scoped>
.staged { display: grid; gap: var(--space-3); min-width: 0; }
.section { display: grid; gap: var(--space-2); min-width: 0; }
.head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); }
.head h3 { margin: 0; font-size: var(--text-sm); font-weight: 600; }
.count { color: var(--text-dim); font-weight: 400; }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.rows { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
.row { display: grid; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-top: 1px solid var(--border); min-width: 0; }
.row:first-child { border-top: 0; }
.row.decided { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.tick { display: flex; align-items: flex-start; gap: var(--space-2); cursor: pointer; min-width: 0; }
.tick input { flex: none; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent); }
.title { font-weight: 500; overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-1); min-width: 0; }
.chip { max-width: 100%; padding: 1px var(--space-2); border: 1px solid var(--border); border-radius: 999px; color: var(--text-dim); font-size: var(--text-xs); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip.match { border-style: dashed; }
a.chip:hover { color: var(--text); border-color: var(--text-dim); }
.choice { justify-self: start; max-width: 100%; }
.flag { min-width: 0; }
.diff { max-height: 160px; margin: var(--space-2) 0 0; padding: var(--space-2); overflow: auto; border-radius: var(--radius); background: var(--surface-2, var(--bg)); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); justify-content: flex-end; padding-top: var(--space-2); }
@media (max-width: 480px) {
  .actions { justify-content: stretch; }
  .actions > * { flex: 1 1 100%; }
}
</style>
