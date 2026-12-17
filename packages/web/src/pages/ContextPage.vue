<script setup lang="ts">
/**
 * The Context page (`/context`), group first and across the whole width. On the left, the group tree (resizable, its
 * width remembered): Every group at the top, Plans beside it, then the root groups and the groups under them. On the
 * right, the chosen group's head (where it sits, its owner, the person's level, and "Just this group", remembered per
 * person) and its tabs, every view a link (`?group=<id>&tab=<tab>&just=1`):
 *
 * - **Items**: the list, its search and Advanced options, status filters and bulk bar, scoped to the group (and those
 *   under it unless "just this group"); each row with its usage over 90 days. A dataset export of the scope.
 * - **Settings** (managers): the group's settings as a page (rules, new-item policy, sweep, files, removal).
 * - **Search**: the context search and crawl tester with the live tree, saved traces, side-by-side compare, the
 *   group's test questions and the questions that found nothing.
 * - **Sources**: what an extension or a later build fills (a read-only "All sources" list for every group).
 * - **Contributors** (managers; every group: admins): fnloom Enterprise's measures, or what they would be.
 * - **Review**: proposals and the review queue for the group and those under it, only what the person decides, plus
 *   answers found unhelpful, duplicates across sources and freshness.
 * - **Costs** (managers; every group: admins) and **Activity**.
 *
 * A tab the person lacks the level for is hidden, never disabled (`visibleTabs`). "From a resource" (`?from=1`) and
 * "Context" (`?remember=1`) stay in the header's actions; an admin adds top-level groups under the tree; "New plan" starts a plan in a new chat.
 */
import type {
  ContextDecideArgs, ContextFile, ContextGroupDeleted, ContextFromResourceArgs, ContextGroupAddArgs, ContextGroupId, ContextGroupUpdateArgs, ContextListItem, ContextMergeArgs, ContextReviewEntry,
  ContextStatusAction, Filter, NewContextStatus, QualifiedName,
} from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppPage from '../app/AppPage.vue';
import { links, ROUTES } from '../app/routes.ts';
import { useRouteQuery } from '../app/url.ts';
import LoadState from '../admin/components/LoadState.vue';
import BulkBar from '../context/components/BulkBar.vue';
import ContextRow from '../context/components/ContextRow.vue';
import FromResourceDialog from '../context/components/FromResourceDialog.vue';
import MemoryDialog from '../context/components/MemoryDialog.vue';
import ReviewPanel from '../context/components/ReviewPanel.vue';
import GroupDialog from '../context/components/GroupDialog.vue';
import GroupTree from '../context/components/GroupTree.vue';
import ProposalsPanel from '../context/components/ProposalsPanel.vue';
import ActivityTab from '../context/components/insight/ActivityTab.vue';
import CostsTab from '../context/components/insight/CostsTab.vue';
import EditionTab from '../context/components/insight/EditionTab.vue';
import FeedbackPanel from '../context/components/insight/FeedbackPanel.vue';
import GroupHeader from '../context/components/insight/GroupHeader.vue';
import SearchTab from '../context/components/insight/SearchTab.vue';
import { addableGroups, exportText, ownGroupId } from '../context/logic/groups.ts';
import { proposalTotal } from '../context/logic/proposals.ts';
import StatusFilter from '../context/components/StatusFilter.vue';
import NewPlanButton from '../context/components/plans/NewPlanButton.vue';
import PlansPanel from '../context/components/plans/PlansPanel.vue';
import SourcesPanel from '../context/sources/components/SourcesPanel.vue';
import ListSearch from '../components/query/ListSearch.vue';
import FoundScores from '../context/components/FoundScores.vue';
import LeftOut from '../context/components/LeftOut.vue';
import SearchOptions from '../context/components/SearchOptions.vue';
import { listSearchOf, optionCount, readSearchOptions, withPer, writeSearchOptions, type ContextSearchOptions } from '../context/logic/search-options.ts';
import { ContextTab, contextPlaceholder, filterOf, isFiltered, sharedFacts, sharedText, type MemoryDraft } from '../context/logic/context.ts';
import { download, scopeOf, shownTab, subtree, visibleTabs, type PageTab } from '../context/logic/insight.ts';
import { actionDoneText, bulkActions, reviewTotal, selectable, sortsByModified, type Acting } from '../context/logic/review.ts';
import { useExtensions } from '../extensions/index.ts';
import { useActorNames } from '../state/actor-names.ts';
import { TREE_WIDTH } from '../state/layout.ts';
import { hubListQuery, useListQuery } from '../state/query.ts';
import { useStores } from '../state/stores.ts';
import { UiButton, UiSplitter, UiTabs } from '../ui/index.ts';
import { useNow } from '../ui/now.ts';

const { context, contextInsight: insight, resources, toasts, chat, session, layout } = useStores();
const review = context.review;
const finder = resources.search();
const router = useRouter();
const extensions = useExtensions();
const now = useNow();
const query = useRouteQuery(ROUTES.context);
const search = useListQuery('contexts');
const rememberOpen = query.text('remember', { push: true });
const fromOpen = query.text('from', { push: true });
const tabChoice = query.choice('tab', ContextTab, 'items');
const groupParam = query.text('group', { push: true });
const justParam = query.text('just');
/** The Sources tab's open source (`?source=`). */
const openSource = query.text('source', { push: true });
const optionsText = query.text('search');
/** The advanced search options, read from and written to `?search=`. */
const options = computed<ContextSearchOptions>({
  get: () => readSearchOptions(optionsText.value),
  set: (next) => { optionsText.value = writeSearchOptions(next); },
});
const optionsSet = computed(() => optionCount(options.value));
/** The Advanced panel: open from the start when any option is set. */
const advancedOpen = ref(optionsSet.value > 0);
const searching = computed(() => (search.value.text ?? '').trim() !== '');

const remembering = computed({ get: () => rememberOpen.value === '1', set: (isOpen) => { rememberOpen.value = isOpen ? '1' : ''; } });
const making = computed({ get: () => fromOpen.value === '1', set: (isOpen) => { fromOpen.value = isOpen ? '1' : ''; } });

const me = computed(() => session.user.value?.id);
const admin = computed(() => session.user.value?.role === 'admin');
const groups = context.groups;
const proposals = context.proposals;
const groupList = computed(() => groups.tree.value.value?.groups ?? []);
const managed = computed(() => new Set<string>(groupList.value.filter((group) => group.level === 'manage').map((group) => group.id)));
const who = computed<Acting>(() => ({ admin: admin.value, me: me.value, manages: (group: string) => managed.value.has(group) }));

// ─── The group shown, "just this group", and its tabs ───

/** The group shown ('' for every group). */
const chosenGroup = computed(() => groupParam.value);
const group = computed(() => (chosenGroup.value === '' ? undefined : groupList.value.find((one) => one.id === chosenGroup.value)));
/**
 * "Just this group": the URL's when it says, else the person's last choice, kept on the hub so it follows them to every
 * device (this browser's copy shows at once, then the hub's replaces it).
 */
const just = computed({
  get: () => (justParam.value === '1' ? true : justParam.value === '0' ? false : layout.contextJust(me.value)),
  set: (value: boolean) => { layout.setContextJust(me.value, value); justParam.value = value ? '1' : '0'; void insight.savePrefs({ justThisGroup: value }); },
});
onMounted(async () => {
  const prefs = await insight.loadPrefs();
  if (prefs !== undefined) { layout.setContextJust(me.value, prefs.justThisGroup); }
});
const scope = computed(() => scopeOf(chosenGroup.value, just.value));
/** The groups the shown scope covers (undefined: every group). */
const scopeGroups = computed(() => (chosenGroup.value === '' ? undefined : just.value ? [chosenGroup.value] : subtree(chosenGroup.value, groupList.value)));
// another group closes the source open on the Sources tab
watch(chosenGroup, () => { openSource.value = ''; });
function chooseGroup(id: string): void {
  groupParam.value = id;
}
const plansShown = computed(() => tabChoice.value === 'plans');
function showPlans(): void { tabChoice.value = 'plans'; }

const reviewCount = computed(() => reviewTotal(review.queue.value.value) + proposalTotal(proposals.page.value.value?.counts));
const tabs = computed<PageTab[]>(() => visibleTabs({
  group: group.value, admin: admin.value, contributors: extensions.contextTabs('contributors').length > 0 ? 'extension' : 'placeholder', reviewCount: reviewCount.value,
}));
const tab = computed({
  get: () => shownTab(tabChoice.value, tabs.value),
  set: (next: string) => { const parsed = ContextTab.safeParse(next); if (parsed.success) { tabChoice.value = parsed.data; } },
});
/** The tabs as words only: eight of them fit beside the tree on a laptop. */
const tabLabels = computed(() => tabs.value.map(({ icon: _icon, ...tab }) => tab));
const treeWidth = computed({ get: () => layout.contextTreeWidth, set: (width: number) => { layout.contextTreeWidth = width; } });
const ownerIds = computed(() => (group.value === undefined ? [] : [group.value.owner]));
const { nameOf } = useActorNames(chat.pickers.source('person'), () => {
  const setBy = review.setting.value.value?.setBy;
  return [...ownerIds.value, ...(setBy === undefined ? [] : [setBy])];
});

// ─── Items ───

const selected = ref<ReadonlySet<QualifiedName>>(new Set());
/** The list's query with the scope's groups as a filter of its own (the list's chips stay the person's). */
const scoped = computed(() => {
  const base = hubListQuery(search.value);
  const groupsNow = scopeGroups.value;
  if (groupsNow === undefined) { return base; }
  const filter: Filter = groupsNow.length === 1 && groupsNow[0] !== undefined ? { field: 'group', op: 'is', value: groupsNow[0] } : { field: 'group', op: 'in', values: groupsNow };
  return { ...base, filters: [...(base.filters ?? []).filter((one) => one.field !== 'group'), filter] };
});
const filter = computed(() => filterOf(withPer(scoped.value, options.value), listSearchOf(options.value)));
onMounted(() => {
  void chat.access.load();
  if (chat.capabilities.value.value === undefined) { void chat.capabilities.load(undefined); }
});
watch(admin, (isAdmin) => { void review.load(isAdmin); }, { immediate: true });
onMounted(() => { void groups.load(); void proposals.load(); });
const placeholder = computed(() => contextPlaceholder(chat.capabilities.value.value?.meaning === true));
watch(() => JSON.stringify(filter.value), () => { void context.show(filter.value); selected.value = new Set(); }, { immediate: true });
context.follow();

const items = computed(() => context.list.items.value);
watch(() => items.value.map((record) => record.name).join('\n'), () => { void insight.loadUsage(items.value.map((record) => record.name)); });
const usageLine = (name: string): string => {
  const use = insight.usage.value.get(name);
  if (use === undefined) { return ''; }
  const total = use.searched + use.loaded + use.crawled + use.injected + use.cited;
  return total === 0 ? 'Not used in 90 days' : `Used ${String(total)} times in 90 days${use.lastAt === undefined ? '' : ` · last ${new Date(use.lastAt).toLocaleDateString()}`}${use.disliked > 0 ? ` · ${String(use.disliked)} unhelpful` : ''}`;
};
const filtered = computed(() => isFiltered(filter.value));
const shared = computed(() => sharedFacts(items.value));
const sharedLine = computed(() => sharedText(shared.value));
const modified = computed(() => sortsByModified(search.value));

const canSelect = (record: ContextListItem): boolean => selectable(record, who.value);
const pickable = computed(() => items.value.filter(canSelect));
const selecting = computed(() => pickable.value.length > 0);
const selectedRecords = computed(() => items.value.filter((record) => selected.value.has(record.name)));
const actions = computed(() => bulkActions(selectedRecords.value, who.value));
const allPicked = computed(() => pickable.value.length > 0 && pickable.value.every((record) => selected.value.has(record.name)));

function toggle(name: QualifiedName): void {
  const next = new Set(selected.value);
  if (next.has(name)) { next.delete(name); } else { next.add(name); }
  selected.value = next;
}

function toggleAll(): void {
  selected.value = allPicked.value ? new Set() : new Set(pickable.value.map((record) => record.name));
}

async function act(action: ContextStatusAction, names: readonly QualifiedName[], reason: string | undefined, key = ''): Promise<void> {
  const result = await review.setStatus({ names: [...names], action, ...(reason === undefined ? {} : { reason }) }, key);
  if (!result.ok) { toasts.error("Couldn't change that", result.problem); return; }
  const { changed, skipped } = result.value;
  const [firstSkipped] = skipped;
  toasts.ok(actionDoneText(action, changed.length, skipped.length), firstSkipped === undefined ? undefined : `${firstSkipped.name}: ${firstSkipped.reason}`);
  const done = new Set<string>(changed.map((change) => change.name));
  selected.value = new Set([...selected.value].filter((name) => !done.has(name)));
  void context.list.refresh();
}

async function exportDataset(): Promise<void> {
  if (chosenGroup.value === '') { return; }
  const result = await insight.dataset({ ...scope.value, group: chosenGroup.value });
  if (!result.ok) { toasts.error("Couldn't export them", result.problem); return; }
  download(`${chosenGroup.value.replace(/[^a-z0-9]+/gi, '-')}.jsonl`, result.value.jsonl, 'application/jsonl');
  toasts.ok(`Exported ${String(result.value.items)} items`);
}

// ─── Review ───

/** Proposals for the scope's groups only. */
const scopedProposals = computed(() => {
  const page = proposals.page.value.value;
  const groupsNow = scopeGroups.value;
  if (page === undefined || groupsNow === undefined) { return page; }
  const inScope = new Set(groupsNow);
  return { ...page, items: page.items.filter((one) => inScope.has(one.group)) };
});
watch(scopeGroups, (groupsNow) => { review.groups.value = groupsNow; void review.loadQueue(); }, { immediate: true });

async function merge(args: ContextMergeArgs, key: string): Promise<void> {
  const result = await review.merge(args, key);
  if (!result.ok) { toasts.error("Couldn't merge them", result.problem); return; }
  toasts.ok('Merged', `Kept ${result.value.kept}; ${result.value.hidden} is hidden.`);
  void context.list.refresh();
}

async function notDuplicate(entry: ContextReviewEntry, key: string): Promise<void> {
  if (entry.other === undefined) { return; }
  const result = await review.notDuplicate({ name: entry.item.name, of: entry.other.name }, key);
  if (!result.ok) { toasts.error("Couldn't clear that flag", result.problem); return; }
  toasts.ok('Not a duplicate', 'The pair won’t be flagged again.');
  void context.list.refresh();
}

async function saveSetting(value: NewContextStatus): Promise<void> {
  const result = await review.saveSetting(value);
  if (result.ok) { toasts.ok('Setting saved'); }
}

async function remember(draft: MemoryDraft): Promise<void> {
  const result = await context.remember(draft);
  if (!result.ok) { return; }
  toasts.ok('Context added', result.value);
  await router.replace(links.contextItem(result.value));
}

// ─── Groups ───

const addable = computed(() => addableGroups(groupList.value, me.value));
const ownGroup = computed(() => ownGroupId(me.value));

const groupOpen = ref(false);
const parentGroup = ref<ContextGroupId | undefined>(undefined);
const openParent = computed(() => (parentGroup.value === undefined ? undefined : groups.group(parentGroup.value)));
function manageGroup(id: ContextGroupId): void { groupParam.value = id; tabChoice.value = 'settings'; }
function newGroup(parent: ContextGroupId | undefined): void { parentGroup.value = parent; groupOpen.value = true; }

async function addGroup(args: ContextGroupAddArgs): Promise<void> {
  const result = await groups.add(args);
  if (!result.ok) { return; }
  toasts.ok('Group added', result.value.name);
  groupOpen.value = false;
  groupParam.value = result.value.id;
  tabChoice.value = 'settings';
}

async function saveGroup(args: ContextGroupUpdateArgs): Promise<void> {
  const result = await groups.update(args);
  if (result.ok) { toasts.ok('Group saved', result.value.name); }
}

async function sweepGroup(id: ContextGroupId): Promise<void> {
  const result = await groups.sweep(id);
  if (!result.ok) { toasts.error("Couldn't sweep it", result.problem); return; }
  const made = result.value.proposals.length;
  toasts.ok(made === 0 ? 'Swept: nothing to propose' : `Swept: ${String(made)} proposals`, made === 0 ? undefined : 'They wait in Review.');
  void proposals.load(true);
}

async function exportGroup(id: ContextGroupId): Promise<void> {
  const result = await groups.export(id);
  if (!result.ok) { toasts.error("Couldn't export it", result.problem); return; }
  download(`${id.replace(/[^a-z0-9]+/gi, '-')}.md`, exportText(result.value.files), 'text/markdown');
}

async function importGroup(id: ContextGroupId, files: ContextFile[]): Promise<void> {
  const result = await groups.import(id, files);
  if (!result.ok) { toasts.error("Couldn't import them", result.problem); return; }
  const { created, updated, proposed, skipped } = result.value;
  const notes = [proposed.length > 0 ? `${String(proposed.length)} proposed` : '', skipped[0] === undefined ? '' : `${skipped[0].path}: ${skipped[0].reason}`].filter((part) => part !== '');
  toasts.ok(`Imported ${String(created.length + updated.length)}`, notes.length === 0 ? undefined : notes.join(' · '));
  void context.list.refresh();
}

/** What removing the group with everything in it would take away, once counted (the settings' confirmation). */
const deleteCounts = ref<ContextGroupDeleted | undefined>(undefined);
async function countGroup(id: ContextGroupId): Promise<void> {
  const result = await groups.deleteDry(id);
  deleteCounts.value = result.ok ? result.value : undefined;
}
async function deleteGroup(id: ContextGroupId): Promise<void> {
  const result = await groups.deleteAll(id);
  deleteCounts.value = undefined;
  if (!result.ok) { return; }
  toasts.ok('Group removed with everything in it', `${String(result.value.items)} items, ${String(result.value.sources)} sources`);
  if (chosenGroup.value === id) { chooseGroup(''); }
}
async function switchGroup(id: ContextGroupId, on: boolean): Promise<void> {
  const result = await groups.switchOn(id, on);
  if (result.ok) { toasts.ok(on ? 'Group turned on' : 'Group turned off', on ? undefined : 'Nothing in it reaches chats, agents or searches until it is turned on.'); }
}

async function removeGroup(id: ContextGroupId, moveTo: ContextGroupId | undefined): Promise<void> {
  const result = await groups.remove(id, moveTo);
  if (!result.ok) { return; }
  toasts.ok('Group removed', result.value.moved > 0 ? `${String(result.value.moved)} items moved` : undefined);
  if (chosenGroup.value === id) { chooseGroup(''); }
}

async function decide(args: ContextDecideArgs): Promise<void> {
  const result = await proposals.decide(args);
  if (!result.ok) { toasts.error("Couldn't decide that", result.problem); return; }
  const [skippedOne] = result.value.skipped;
  if (skippedOne !== undefined) { toasts.error("Couldn't decide that", skippedOne.reason); return; }
  const done = result.value.decided[0];
  toasts.ok(done?.status === 'rejected' ? 'Rejected' : done?.status === 'partial' ? 'Partly applied' : 'Applied');
  void context.list.refresh();
  void review.loadQueue();
}
watch(() => proposals.mine.value, () => { void proposals.load(); });

async function fromResource(args: ContextFromResourceArgs): Promise<void> {
  const result = await context.fromResource(args);
  if (!result.ok) { return; }
  const made = [...result.value.created, ...result.value.updated];
  const first = made[0];
  toasts.ok(result.value.created.length > 0 ? `Made ${made.length} context ${made.length === 1 ? 'item' : 'items'}` : 'Context updated', `${result.value.links} links`);
  await router.replace(first === undefined ? links.context() : links.contextItem(first));
}

// a trace opened from a chat answer's "Show the crawl"
const traceParam = query.text('trace');
watch(traceParam, async (id) => {
  if (id === '') { return; }
  tabChoice.value = 'search';
  await insight.open(id);
  if (insight.opened.value.value !== undefined) { insight.trace.value = insight.opened.value.value; }
}, { immediate: true });
</script>

<template>
  <AppPage title="Context" guide="context" width="full" description="What agents can be given: systems’ skills and guides, memory, and context made from resources, kept in groups.">
    <template #actions>
      <NewPlanButton />
      <UiButton icon="file" data-testid="context-from-resource" @click="making = true">From a resource</UiButton>
      <UiButton variant="primary" icon="plus" data-testid="context-remember" @click="remembering = true">Context</UiButton>
    </template>
    <div class="layout" :style="{ '--tree-width': `${treeWidth}px` }">
      <GroupTree
        class="tree" :groups="groupList" :selected="plansShown ? '#plans' : chosenGroup" :loading="groups.tree.loading.value" :problem="groups.tree.problem.value" plans :top-level="admin"
        @select="(id) => { chooseGroup(id); if (plansShown) { tabChoice = 'items'; } }" @manage="manageGroup" @add="newGroup" @plans="showPlans"
      />
      <UiSplitter v-model="treeWidth" class="splitter" label="Group tree width" :min="TREE_WIDTH.min" :max="TREE_WIDTH.max" :reset="TREE_WIDTH.reset" />
      <div class="main">
        <PlansPanel v-if="plansShown" :now="now" />
        <template v-else>
          <GroupHeader v-model:just="just" :group="group" :groups="groupList" :owner-name="group === undefined ? '' : nameOf(group.owner)" @select="chooseGroup" />
          <UiTabs v-model="tab" :tabs="tabLabels" label="Context sections" data-testid="context-tabs">
            <template #default="{ value }">
              <div v-if="value === 'items'" class="items">
                <ListSearch v-model="search" list="contexts" label="context" :placeholder="placeholder" ranked :count="items.length" :more="context.list.hasMore.value" :partial="context.list.partial.value" data-testid="context-filters">
                  <UiButton
                    variant="ghost" size="sm" icon="filter" :aria-expanded="advancedOpen ? 'true' : 'false'" aria-controls="context-advanced" data-testid="context-advanced"
                    @click="advancedOpen = !advancedOpen"
                  >
                    Advanced{{ optionsSet > 0 ? ` (${optionsSet})` : '' }}
                  </UiButton>
                  <UiButton v-if="chosenGroup !== ''" variant="ghost" size="sm" icon="download" :loading="insight.exporting.busy.value" data-testid="context-dataset" @click="exportDataset">Dataset</UiButton>
                </ListSearch>
                <SearchOptions v-if="advancedOpen" id="context-advanced" v-model="options" :searching="searching" :meaning="chat.capabilities.value.value?.meaning !== false" :decision="context.judging.value" />
                <StatusFilter v-model="search" :status-counts="review.statusCounts.value.value" :asker-counts="review.askerCounts.value.value" />
                <BulkBar v-if="selected.size > 0" :count="selected.size" :actions="actions" :busy="review.acting.busy.value" @act="act" @clear="selected = new Set()" />
                <LoadState
                  :loading="context.list.loading.value && !context.list.loaded.value" :problem="context.list.problem.value" :ready="context.list.loaded.value" :empty="items.length === 0"
                  :empty-title="filtered ? 'Nothing matches' : 'No context yet'"
                  :empty-body="filtered ? 'Try other words, another status, every origin, or the groups under this one.' : 'Systems add their skills and guides here; memory and context made from resources join them.'"
                  empty-icon="book" @retry="context.show(filter)"
                >
                  <p v-if="sharedLine !== ''" class="shared" data-testid="context-shared">{{ sharedLine }}</p>
                  <label v-if="selecting" class="check-all">
                    <input type="checkbox" :checked="allPicked" data-testid="context-select-all" @change="toggleAll" />Select every item shown{{ admin ? '' : ' that is yours' }}
                  </label>
                  <ul class="list" :class="{ refreshing: context.list.loading.value, selecting }" data-testid="context-list">
                    <li v-for="record in items" :key="record.name" :class="{ picked: selected.has(record.name) }">
                      <label v-if="selecting" class="check" :class="{ blank: !canSelect(record) }">
                        <input
                          v-if="canSelect(record)" type="checkbox" :checked="selected.has(record.name)" :aria-label="`Select ${record.decl.title ?? record.decl.description}`"
                          data-testid="context-select" :data-context="record.name" @change="toggle(record.name)"
                        />
                      </label>
                      <div class="row-cell">
                        <ContextRow :record="record" :to="links.contextItem(record.name)" :now="now" :shared="shared" :found="record.found" :modified="modified" />
                        <p v-if="usageLine(record.name) !== '' || (!just && record.group !== undefined && record.group !== chosenGroup && chosenGroup !== '')" class="usage" data-testid="context-usage">
                          <template v-if="!just && chosenGroup !== '' && record.group !== undefined && record.group !== chosenGroup">In {{ groups.group(record.group)?.path.join(' › ') ?? record.group }} · </template>{{ usageLine(record.name) }}
                        </p>
                        <FoundScores :found="record.found" />
                      </div>
                    </li>
                  </ul>
                  <div v-if="context.list.hasMore.value" class="more">
                    <UiButton variant="ghost" :loading="context.list.loadingMore.value" data-testid="more" @click="context.list.more()">Show more</UiButton>
                  </div>
                </LoadState>
                <LeftOut v-if="context.list.loaded.value" :filtered="context.leftOut.value" />
              </div>
              <GroupDialog
                v-else-if="value === 'settings' && group" :open="true" inline :group="group" :groups="groupList" :busy="groups.saving.busy.value" :sweeping="groups.sweeping.busy.value"
                :problem="groups.saving.problem.value" :swept="groups.swept.value.get(group.id)"
                :admin="admin" :delete-counts="deleteCounts?.groups === undefined ? undefined : deleteCounts"
                @save="saveGroup" @sweep="sweepGroup" @export="exportGroup" @import="importGroup" @remove="removeGroup"
                @switch="switchGroup" @count="countGroup" @delete-all="deleteGroup" @cancel-delete="deleteCounts = undefined"
              />
              <SearchTab v-else-if="value === 'search'" :scope="scope" :admin="admin" :can-add="group !== undefined && group.level !== 'view'" />
              <SourcesPanel v-else-if="value === 'sources'" v-model:source="openSource" :group="chosenGroup" :groups="groupList" :me="me" />
              <EditionTab v-else-if="value === 'contributors'" :tab="value" :group="group" :scope="scope" />
              <div v-else-if="value === 'review'" class="review-tab">
                <ProposalsPanel
                  v-model:mine="proposals.mine.value" :page="scopedProposals" :loading="proposals.page.loading.value" :problem="proposals.page.problem.value"
                  :now="now" :busy-id="proposals.busyId.value" :name-of="nameOf" @retry="proposals.load()" @decide="decide"
                />
                <ReviewPanel
                  :show-setting="admin && group === undefined"
                  :page="review.queue.value.value" :loading="review.queue.loading.value" :problem="review.queue.problem.value"
                  :setting="review.setting.value.value" :setting-busy="review.saving.busy.value" :setting-problem="review.saving.problem.value"
                  :now="now" :busy-key="review.busyKey.value" :name-of="nameOf"
                  @retry="review.loadQueue(false)" @setting="saveSetting" @status="(action, name, reason, key) => act(action, [name], reason, key)" @merge="merge" @not-duplicate="notDuplicate"
                />
                <FeedbackPanel :scope="scope" />
              </div>
              <CostsTab v-else-if="value === 'costs'" :scope="scope" :group-name="group?.name ?? 'every-group'" :manages="admin || group?.level === 'manage'" />
              <ActivityTab v-else-if="value === 'activity'" :scope="scope" />
            </template>
          </UiTabs>
        </template>
      </div>
    </div>
    <MemoryDialog
      v-model:open="remembering" :multi-user="chat.access.multiUser.value" :groups="addable" :default-group="group !== undefined && group.level !== 'view' ? group.id : ownGroup" :busy="context.remembering.busy.value"
      :problem="context.remembering.problem.value" @save="remember"
    />
    <GroupDialog
      v-model:open="groupOpen" :parent="openParent" :groups="groupList" :busy="groups.saving.busy.value" :problem="groups.saving.problem.value" @add="addGroup"
    />
    <FromResourceDialog
      v-model:open="making" :busy="context.making.busy.value" :problem="context.making.problem.value"
      :found="finder.found.value.value ?? []" :finding="finder.found.loading.value" :find-problem="finder.found.problem.value" @find="finder.search($event)" @save="fromResource"
    />
  </AppPage>
</template>

<style scoped>
.layout { display: grid; gap: var(--space-3); min-width: 0; }
.main { display: grid; align-content: start; gap: var(--space-3); min-width: 0; }
.splitter { display: none; }
@media (min-width: 900px) {
  .layout { grid-template-columns: var(--tree-width) auto minmax(0, 1fr); gap: 0; align-items: start; }
  .splitter { display: block; align-self: stretch; }
  .main { padding-left: var(--space-3); }
  .tree { position: sticky; top: var(--space-3); max-height: calc(100vh - 140px); overflow: auto; }
}
.items { display: grid; align-content: start; gap: var(--space-3); min-width: 0; }
.review-tab { display: grid; gap: var(--space-5); min-width: 0; }
.list {
  display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-sm);
  list-style: none; overflow: hidden; transition: opacity var(--fast) var(--ease);
}
.list > li + li { border-top: 1px solid var(--border); }
.list.selecting > li { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: stretch; }
.list > li.picked { background: color-mix(in oklab, var(--accent) 6%, var(--surface)); }
.check { display: grid; place-items: center; width: calc(16px + var(--space-3) * 2); padding-left: var(--space-2); cursor: pointer; }
.check.blank { cursor: default; }
.check input, .check-all input { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); cursor: pointer; }
.check-all { display: inline-flex; align-items: center; gap: var(--space-2); justify-self: start; color: var(--text-dim); font-size: var(--text-sm); cursor: pointer; }
.shared { margin: 0 0 var(--space-2); color: var(--text-dim); font-size: var(--text-sm); }
.usage { margin: 0; padding: 0 var(--space-4) var(--space-2); color: var(--text-faint); font-size: var(--text-xs); }
.refreshing { opacity: 0.7; }
.row-cell { display: grid; min-width: 0; }
.more { display: flex; justify-content: center; }
</style>
