<script setup lang="ts">
/**
 * The Costs tab: what context has cost in a window, for the group shown (and those under it, unless "just this
 * group") or every group. A KPI row (spend against the window before, cost per used item, the top source, budget use),
 * spend over time stacked by kind of work (or by source or sub-group), breakdowns by source, owner, sub-group, model,
 * person and kind of work, the costliest items, files and sources, cost per useful item per source, budget bars with
 * a forecast, and a receipt per import or sync. Every chart's rows save as CSV.
 */
import { QualifiedName, type ContextCostsView, type ContextScopeQuery, type CostBucket, type CostSlice, type CostStack } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import LoadState from '../../../admin/components/LoadState.vue';
import ProNote from '../../../pro/ProNote.vue';
import SpendMeter from '../../../admin/components/SpendMeter.vue';
import { links } from '../../../app/routes.ts';
import { useStores } from '../../../state/stores.ts';
import { UiButton, UiInput, UiSegmented, UiSelect } from '../../../ui/index.ts';
import { changeText, csv, download, duration, money } from '../../logic/insight.ts';
import BreakdownBars from './BreakdownBars.vue';
import StackedBars from './StackedBars.vue';

const props = withDefaults(defineProps<{ scope: ContextScopeQuery; groupName: string; manages?: boolean }>(), { manages: false });
const { contextInsight: insight, toasts } = useStores();
const days = ref<'7' | '30' | '90' | '365'>('30');
const bucket = ref<CostBucket>('day');
const stack = ref<CostStack>('op');

function load(quiet = false): void {
  void insight.loadCosts({ ...props.scope, days: Number(days.value), bucket: bucket.value, stack: stack.value }, quiet);
}
watch(() => [JSON.stringify(props.scope), days.value, bucket.value, stack.value], () => { load(); }, { immediate: true });

const view = computed<ContextCostsView | undefined>(() => insight.costs.value.value);
const usedItems = computed(() => view.value?.perUseful.reduce((sum, one) => sum + one.used, 0) ?? 0);
const perUsed = computed(() => (usedItems.value === 0 ? undefined : (view.value?.total ?? 0) / usedItems.value));
const topSource = computed(() => view.value?.by.source.find((slice) => slice.key !== ''));
const budgetUse = computed(() => {
  const budgets = view.value?.budgets ?? [];
  const max = budgets.reduce((sum, one) => sum + one.rule.maxCost, 0);
  return max <= 0 ? undefined : budgets.reduce((sum, one) => sum + one.spent, 0) / max;
});
const itemLink = (slice: CostSlice) => { const name = QualifiedName.safeParse(slice.key); return name.success ? links.contextItem(name.data) : undefined; };
// ─── the group's own budget, set by its managers ───
const own = computed(() => view.value?.budgets.find((one) => one.rule.target.scope === 'contextGroup' && one.rule.target.group === props.scope.group));
const budgetAmount = ref('');
const budgetDays = ref<'7' | '30' | '90'>('30');
const budgetOnLimit = ref<'ask' | 'wait' | 'refuse'>('ask');
watch(own, (now) => {
  budgetAmount.value = now === undefined ? '' : String(now.rule.maxCost);
  const window = now !== undefined && typeof now.rule.period === 'object' ? Math.round(now.rule.period.window / 86_400_000) : 30;
  budgetDays.value = window === 7 ? '7' : window === 90 ? '90' : '30';
  if (now !== undefined) { budgetOnLimit.value = now.rule.onLimit; }
}, { immediate: true });
const reload = () => ({ ...props.scope, days: Number(days.value), bucket: bucket.value, stack: stack.value });
async function saveBudget(): Promise<void> {
  const amount = Number(budgetAmount.value);
  if (props.scope.group === undefined || !Number.isFinite(amount) || amount <= 0) { toasts.error('Not set', 'Give the most it may spend, in dollars.'); return; }
  const result = await insight.setBudget({ group: props.scope.group, maxCost: amount, days: Number(budgetDays.value), onLimit: budgetOnLimit.value }, reload());
  if (result.ok) {
    const lowered = result.value.lowered ?? [];
    toasts.ok('Budget set', lowered.length === 0 ? undefined : `${String(lowered.length)} ${lowered.length === 1 ? 'group budget' : 'group budgets'} under it ${lowered.length === 1 ? 'was' : 'were'} lowered to fit.`);
  } else { toasts.error("Couldn't set the budget", result.problem); }
}
async function clearBudget(): Promise<void> {
  if (props.scope.group === undefined) { return; }
  const result = await insight.clearBudget(props.scope.group, reload());
  if (result.ok) { toasts.ok('Budget cleared'); } else { toasts.error("Couldn't clear the budget", result.problem); }
}

const DAY_CHOICES = [{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }, { value: '365', label: 'Year' }] as const;

/** Every row behind the spend-over-time chart, as CSV. */
function seriesCsv(): void {
  const costs = view.value;
  if (costs === undefined) { return; }
  const keys = costs.keys;
  download(`context-spend-${props.groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`, csv(['when', 'total', ...keys.map((key) => key.label)], costs.series.map((point) => [point.bucket, point.total.toFixed(6), ...keys.map((key) => (point.parts[key.key] ?? 0).toFixed(6))])));
}

function receiptsCsv(): void {
  const receipts = view.value?.receipts ?? [];
  download('context-receipts.csv', csv(['started', 'kind', 'group', 'source', 'seen', 'decided', 'imported', 'removed', 'cost', 'calls', 'computer ms'], receipts.map((one) => [
    new Date(one.startedAt).toISOString(), one.kind, one.group, one.source ?? '', one.files.seen, one.files.decided, one.files.imported, one.files.removed, one.cost.toFixed(6), one.calls, Math.round(one.computeMs),
  ])));
}
</script>

<template>
  <div class="costs" data-testid="context-costs">
    <ProNote page="context-costs" />
    <div class="controls">
      <UiSegmented v-model="days" :options="DAY_CHOICES" label="Window" data-testid="costs-days" />
      <UiSegmented v-model="bucket" :options="[{ value: 'day', label: 'Days' }, { value: 'week', label: 'Weeks' }, { value: 'month', label: 'Months' }]" label="Bars by" />
      <UiSegmented v-model="stack" :options="[{ value: 'op', label: 'Kind of work' }, { value: 'source', label: 'Source' }, { value: 'group', label: 'Sub-group' }]" label="Stacked by" data-testid="costs-stack" />
    </div>
    <LoadState :loading="insight.costs.loading.value && view === undefined" :problem="insight.costs.problem.value" :ready="view !== undefined" :empty="false" @retry="load()">
      <template v-if="view">
        <div class="kpis" data-testid="costs-kpis">
          <div class="kpi"><span class="label">Spent in {{ days }} days</span><strong class="value">{{ money(view.total) }}</strong><span class="sub">{{ changeText(view.total, view.previous) }}</span></div>
          <div class="kpi"><span class="label">Cost per used item</span><strong class="value">{{ perUsed === undefined ? '—' : money(perUsed) }}</strong><span class="sub">{{ usedItems }} items used at least once</span></div>
          <div class="kpi"><span class="label">Top source</span><strong class="value">{{ topSource?.label ?? 'None yet' }}</strong><span class="sub">{{ topSource ? money(topSource.cost) : 'Sources show here once added' }}</span></div>
          <div class="kpi"><span class="label">Budget use</span><strong class="value">{{ budgetUse === undefined ? 'No budget' : `${Math.round(budgetUse * 100)}%` }}</strong><span class="sub">{{ view.calls }} model calls · {{ duration(view.computeMs) }} computer time</span></div>
        </div>
        <div class="panel">
          <div class="panel-head">
            <span />
            <UiButton size="sm" variant="ghost" icon="download" data-testid="costs-series-csv" @click="seriesCsv">CSV</UiButton>
          </div>
          <StackedBars :title="`Spend over time (UTC days${bucket === 'week' ? ', weeks from Monday' : ''}), by ${stack === 'op' ? 'kind of work' : stack === 'source' ? 'source' : 'sub-group'}`" :points="view.series" :keys="view.keys" :format="money" testid="costs-series" />
        </div>
        <div class="grid">
          <BreakdownBars title="By source" :slices="view.by.source" testid="costs-by-source" />
          <BreakdownBars title="By owner" :slices="view.by.owner" testid="costs-by-owner" />
          <BreakdownBars title="By sub-group" :slices="view.by.group" testid="costs-by-group" />
          <BreakdownBars title="By model" :slices="view.by.model" testid="costs-by-model" />
          <BreakdownBars title="By person who started it" :slices="view.by.actor" testid="costs-by-person" />
          <BreakdownBars title="By kind of work" :slices="view.by.op" testid="costs-by-op" />
        </div>
        <div class="grid">
          <BreakdownBars title="Costliest items" :slices="view.top.items" :link-of="itemLink" testid="costs-top-items" />
          <BreakdownBars title="Costliest files" :slices="view.top.files" empty="No file from a source has cost anything yet." testid="costs-top-files" />
          <BreakdownBars title="Costliest sources" :slices="view.top.sources" empty="No source has cost anything yet." testid="costs-top-sources" />
        </div>
        <section class="panel" data-testid="costs-per-useful">
          <h3 class="title">Cost per useful item</h3>
          <p class="dim">Spend on a source's items divided by those used at least once in the window (found by an agent, loaded, crawled, injected or cited).</p>
          <table class="table">
            <thead><tr><th>Source</th><th>Spent</th><th>Items</th><th>Used</th><th>Per used item</th></tr></thead>
            <tbody>
              <tr v-for="one in view.perUseful" :key="one.key"><td>{{ one.label }}</td><td>{{ money(one.cost) }}</td><td>{{ one.items }}</td><td>{{ one.used }}</td><td>{{ one.perUsed === undefined ? '—' : money(one.perUsed) }}</td></tr>
              <tr v-if="view.perUseful.length === 0"><td colspan="5" class="dim">Nothing spent on items in this window.</td></tr>
            </tbody>
          </table>
        </section>
        <section class="panel" data-testid="costs-budgets">
          <h3 class="title">Budgets</h3>
          <p v-if="view.budgets.length === 0" class="dim">No budget is set on this group or its sources.</p>
          <form v-if="manages && scope.group !== undefined" class="budget-form" data-testid="group-budget-form" @submit.prevent="saveBudget">
            <UiInput v-model="budgetAmount" label="This group's budget ($)" inputmode="decimal" placeholder="5.00" data-testid="group-budget-amount" />
            <UiSelect v-model="budgetDays" label="Over" :options="[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }]" />
            <UiSelect v-model="budgetOnLimit" label="When it is reached" :options="[{ value: 'ask', label: 'Pause and ask a manager' }, { value: 'wait', label: 'Wait for the window' }, { value: 'refuse', label: 'Refuse the work' }]" />
            <div class="budget-actions">
              <UiButton type="submit" variant="primary" icon="check" :loading="insight.budgeting.busy.value" data-testid="group-budget-save">{{ own ? 'Change budget' : 'Set budget' }}</UiButton>
              <UiButton v-if="own" variant="ghost" icon="trash" data-testid="group-budget-clear" @click="clearBudget">Clear</UiButton>
            </div>
            <p class="dim small">It covers this group and the groups under it. It can't be above a budget that already covers them (the hub's, or a group's above it).</p>
          </form>
          <div v-for="one in view.budgets" :key="one.rule.id" class="budget">
            <span class="budget-name">{{ one.label }}</span>
            <SpendMeter :spent="one.spent" :max="one.rule.maxCost" />
            <span class="dim">Forecast {{ money(one.forecast) }} by the end of its window{{ one.forecast > one.rule.maxCost ? ' (over: it will ' + (one.rule.onLimit === 'ask' ? 'pause and ask' : one.rule.onLimit === 'wait' ? 'wait' : 'refuse') + ')' : '' }}</span>
          </div>
        </section>
        <section class="panel" data-testid="costs-receipts">
          <div class="panel-head">
            <h3 class="title">Receipts</h3>
            <UiButton v-if="view.receipts.length > 0" size="sm" variant="ghost" icon="download" @click="receiptsCsv">CSV</UiButton>
          </div>
          <p v-if="view.receipts.length === 0" class="dim">One receipt per import or sync shows here: files seen, decided, imported and removed, and what each kind of work cost.</p>
          <ul v-else class="receipts">
            <li v-for="one in view.receipts" :key="one.id" class="receipt">
              <strong>{{ one.kind === 'sync' ? 'Sync' : one.kind === 'reevaluate' ? 'Re-evaluation' : one.kind === 'resource' ? 'From a resource' : 'Import' }}</strong>
              <span class="dim">{{ new Date(one.startedAt).toLocaleString() }} · {{ one.status }}</span>
              <span>{{ one.files.seen }} seen · {{ one.files.decided }} decided · {{ one.files.imported }} imported · {{ one.files.removed }} removed</span>
              <span>{{ money(one.cost) }} · {{ one.calls }} calls<template v-for="(cost, op) in one.byOp" :key="op"> · {{ op }} {{ money(cost) }}</template></span>
            </li>
          </ul>
        </section>
      </template>
    </LoadState>
  </div>
</template>

<style scoped>
.costs { display: grid; gap: var(--space-4); min-width: 0; }
.controls { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: var(--space-3); }
.kpi { display: grid; gap: 2px; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.kpi .label { color: var(--text-dim); font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.04em; }
.kpi .value { font-size: var(--text-xl, 1.4rem); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.kpi .sub { color: var(--text-faint); font-size: var(--text-xs); }
.panel { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--space-3); }
.title { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.table th, .table td { padding: 4px var(--space-2); border-bottom: 1px solid var(--border); text-align: left; }
.budget { display: grid; grid-template-columns: minmax(120px, 1fr) minmax(160px, 2fr); align-items: center; gap: var(--space-1) var(--space-3); }
.budget .dim { grid-column: 1 / -1; font-size: var(--text-xs); }
.budget-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); align-items: end; gap: var(--space-2); margin-top: var(--space-2); padding-top: var(--space-2); border-top: 1px solid var(--border); }
.budget-actions { display: flex; gap: var(--space-2); }
.budget-form .small { grid-column: 1 / -1; font-size: var(--text-xs); }
.receipts { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.receipt { display: grid; gap: 2px; padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); font-size: var(--text-sm); }
</style>
