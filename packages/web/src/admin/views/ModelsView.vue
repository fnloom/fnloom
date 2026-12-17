<script setup lang="ts">
/**
 * Providers and models, the tab in the URL: the configured providers (add one, edit one keeping its keys, remove one), every model
 * they offer, the model categories agents choose from, the model roles (which model transcribes, dictates, speaks,
 * describes images, reads text in them and makes decisions; `?role=` opens one), who picks suggestions (a decision
 * model, an LLM, or none for the score alone; `?decision=1` opens it), who filters search hits (fns and context, `?search=fn` opens one), the auto mode classifier that checks a chat's calls in auto mode (`?classifier=1` opens it),
 * the model search finds meaning with (the index's document and query embedders, their pools and a rebuild after a change;
 * `?embedder=1` opens it), where the index embeds pictures (off, the text model's space, or a model of their own;
 * `?images=1` opens it) and each model's limits (`?model=` opens one). The providers tab also holds zero data
 * retention: whether every call must keep no data at its provider, and the models in use that can't, each linking to
 * where it is set. The pools tab lists the model pools: models served by two or more instances of one system, each
 * instance with its calls and whether it is left out after a failure (read again every few seconds while open).
 */
import { isLiveModel, ModelRole, SearchItemKind, type AutoClassifier, type SearchDecision, type EmbedderChoice, type ImageEmbedding, type ModelCategory, type SessionId, type SuggestDecision, type ModelLimits, type ProviderEdit, type RoleChoice } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import AppPage from '../../app/AppPage.vue';
import { useParamChoice, useRouteQuery } from '../../app/url.ts';
import { ROUTES } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiEmpty, UiInput, UiSegmented, UiSwitch, UiTabs, type TabItem } from '../../ui/index.ts';
import { RouterLink } from 'vue-router';
import { links } from '../../app/routes.ts';
import CategoryDialog from '../components/CategoryDialog.vue';
import DecisionDialog from '../components/DecisionDialog.vue';
import SearchDecisionDialog from '../components/SearchDecisionDialog.vue';
import ClassifierDialog from '../components/ClassifierDialog.vue';
import ImageEmbeddingDialog from '../components/ImageEmbeddingDialog.vue';
import EmbedderDialog from '../components/EmbedderDialog.vue';
import { embedderText, embedderWorks } from '../logic/embedders.ts';
import { IMAGE_USE_WORDS, imageSettingText, spaceText } from '../logic/images.ts';
import { classifierText } from '../logic/classifier.ts';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import LoadState from '../components/LoadState.vue';
import ModelLimitsDialog from '../components/ModelLimitsDialog.vue';
import ModelRoleDialog from '../components/ModelRoleDialog.vue';
import ModelTable from '../components/ModelTable.vue';
import ModelsSyncCard from '../components/ModelsSyncCard.vue';
import { deprecatedText } from '../../chat/logic/models.ts';
import ModelPools from '../components/ModelPools.vue';
import ProviderDialog from '../components/ProviderDialog.vue';
import RuleList from '../components/RuleList.vue';
import RuleRow from '../components/RuleRow.vue';
import RolePitch from '../components/RolePitch.vue';
import type { ModelInfo, ModelRoleView } from '@fnloom/core';
import { modelProviderName, PROVIDER_NAME, type CategoryBody } from '../logic/forms.ts';
import { CHOOSER_WORDS, decisionModelText, SEARCH_ITEM_WORDS, SEARCH_JUDGE_WORDS, searchDecisionText } from '../logic/suggestions.ts';
import {
  LIMIT_FIELDS, LIMIT_SOURCE_WORDS, LIMIT_WORDS, resolvedText, ROLE_FROM_WORDS, ROLE_PITCH, ROLE_WORDS, roleLanguage, roleUnset, rolesShown, roleWorks, streamingText, pageOfLimits, unsetSummary, unsetText,
} from '../logic/roles.ts';
import type { IconName } from '../../ui/index.ts';
import { ModelsTab } from '../sections.ts';
import SpendPanel from '../components/SpendPanel.vue';
import type { ProviderRow } from '../state/models.ts';

const { admin, toasts, chat } = useStores();
const suggestions = admin.suggestions;
const classifier = admin.classifier;
const images = admin.images;
const embedder = admin.embedder;
const zdr = admin.zdr;
/** Whether zero data retention is required now (off until the setting is loaded). */
const zdrOn = computed(() => zdr.setting.value.value?.value.required === true);
const zdrProblems = computed(() => zdr.setting.value.value?.problems ?? []);
/** A ZDR problem's link to where its model is set. */
const zdrLink = (fix: Readonly<Record<string, string>>) => { const { tab: to, ...rest } = fix; return links.models(ModelsTab.safeParse(to).data ?? 'roles', rest); };

/** Pull the model list now: a newer one rebuilds the hub AI, so the models and roles are read again. */
async function syncModels(): Promise<void> {
  const result = await modelsSync.sync();
  if (!result.ok) { toasts.error(modelsSync.syncing.problem.value); return; }
  void models.load(true);
  void roles.loadRoles(true);
  if (result.value.lastError === undefined) { toasts.ok('Model list updated', `${result.value.models} models${result.value.deprecated > 0 ? `, ${result.value.deprecated} deprecated` : ''}.`); }
}
async function setModelsSync(enabled: boolean): Promise<void> {
  const result = await modelsSync.save({ enabled });
  if (result.ok) { toasts.ok(enabled ? 'The model list updates daily' : 'Daily model list updates off'); }
}
async function setZdr(required: boolean): Promise<void> {
  const result = await zdr.save({ required });
  if (!result.ok) { return; }
  // the hub AI was rebuilt: the models' marks and the roles' problems changed
  void models.load(true);
  void roles.loadRoles(true);
  toasts.ok(required ? 'Zero data retention required' : 'Zero data retention no longer required', required && result.value.problems.length > 0 ? `${result.value.problems.length} models in use can't keep it; calls to them are refused.` : '');
}
const localSearch = admin.localSearch;
/** The confirmation before the Ollama system is added (the admin's say-so). */
const addOllamaOpen = ref(false);
const models = admin.models;
const modelsSync = admin.modelsSync;
/** The model a role resolves to now, among the hub's models. */
function roleModel(row: ModelRoleView): ModelInfo | undefined {
  const resolved = row.resolved !== undefined && 'model' in row.resolved ? row.resolved : undefined;
  return resolved === undefined ? undefined : (models.models.value.value ?? []).find((m) => m.id === resolved.model && m.provider === resolved.provider);
}
/** A role's row: what it resolves to, and for a hearing role how its model streams. */
function roleDetail(row: ModelRoleView): string {
  const model = roleModel(row);
  const streaming = streamingText(row.role, model);
  return streaming === undefined ? resolvedText(row) : `${resolvedText(row)} · ${streaming}`;
}
const tab = useParamChoice('tab', ModelsTab, 'providers');
/** The models search, kept in the URL (`?q=`) once typing pauses. */
const query = useRouteQuery(ROUTES.models);
const roles = admin.roles;
/** The role whose editor is open (`?role=`), and the model whose limits are (`?model=`). */
/** The Limits tab's search, which models it shows (all, or those an admin changed), and how many pages of 50. */
const limitText = ref('');
const limitShow = ref<'all' | 'changed'>('all');
/** Every role (those with no model first), or only those with no model. */
const roleShow = ref<'all' | 'unset'>('all');
const unsetCount = computed(() => (roles.roles.value.value ?? []).filter(roleUnset).length);
const roleRows = computed(() => rolesShown(roles.roles.value.value ?? [], roleShow.value));
const ROLE_SHOWS = computed(() => [{ value: 'all' as const, label: 'All roles' }, { value: 'unset' as const, label: unsetCount.value === 0 ? 'Not set' : `Not set (${unsetCount.value})` }]);
watch(unsetCount, (count) => { if (count === 0) { roleShow.value = 'all'; } });
const limitPages = ref(1);
const LIMIT_SHOWS = [{ value: 'all', label: 'All' }, { value: 'changed', label: 'Changed here' }] as const;
const limitRows = computed(() => pageOfLimits(roles.limits.value.value ?? [], { text: limitText.value, changed: limitShow.value === 'changed', pages: limitPages.value }));
watch([limitText, limitShow], () => { limitPages.value = 1; });
watch(roles.limitsDeprecated, () => { limitPages.value = 1; void roles.loadLimits(true); });
const roleParam = query.text('role', { push: true });
const openRole = computed(() => { const parsed = ModelRole.safeParse(roleParam.value); return parsed.success ? parsed.data : undefined; });
const openModel = query.text('model', { push: true });
const roleOpen = computed({ get: () => openRole.value !== undefined, set: (isOpen) => { if (!isOpen) { roleParam.value = ''; } } });
const decisionParam = query.text('decision', { push: true });
const decisionOpen = computed({ get: () => decisionParam.value === '1', set: (isOpen) => { decisionParam.value = isOpen ? '1' : ''; } });
/** The item kind whose search setting is open (`?search=fn` or `context`). */
const searchParam = query.text('search', { push: true });
const searchItem = computed(() => { const parsed = SearchItemKind.safeParse(searchParam.value); return parsed.success ? parsed.data : undefined; });
const searchOpen = computed({ get: () => searchItem.value !== undefined, set: (isOpen) => { if (!isOpen) { searchParam.value = ''; } } });
/** Who filters each item kind's search hits now (nobody until the settings are loaded or set). */
const searchJudge = (item: SearchItemKind) => suggestions.search.value.value?.[item].value.by ?? 'none';
const classifierParam = query.text('classifier', { push: true });
const classifierOpen = computed({ get: () => classifierParam.value === '1', set: (isOpen) => { classifierParam.value = isOpen ? '1' : ''; } });
const embedderParam = query.text('embedder', { push: true });
const embedderOpen = computed({ get: () => embedderParam.value === '1', set: (isOpen) => { embedderParam.value = isOpen ? '1' : ''; } });
const imagesParam = query.text('images', { push: true });
const imagesOpen = computed({ get: () => imagesParam.value === '1', set: (isOpen) => { imagesParam.value = isOpen ? '1' : ''; } });
/** The pictures setting's choice, and whether a space is in use now. */
const imageUse = computed(() => images.setting.value.value?.value.use ?? 'text');
const imageWorks = computed(() => spaceText(images.setting.value.value?.state).works);
const limitsOpen = computed({ get: () => openModel.value !== '', set: (isOpen) => { if (!isOpen) { openModel.value = ''; } } });
const editingRole = computed(() => (openRole.value === undefined ? undefined : roles.role(openRole.value)));
const editingLimits = computed(() => roles.limits.value.value?.find((l) => l.model === openModel.value));
const ROLE_ICON = { chat: 'chat', transcribe: 'file', dictate: 'mic', speak: 'music', describe: 'image', ocr: 'eye', decide: 'sparkles', metadata: 'book', plan: 'tree', plan_agent: 'search', sweep_check: 'filter', sweep_write: 'edit', compact: 'layers', image: 'image', source_pick: 'folder', chat_suggest: 'chat', action_messages: 'sparkles' } as const satisfies Record<ModelRole, IconName>;
const providerOpen = ref(false);
/** The saved provider open in the dialog to edit; undefined when adding one. */
const editingProvider = shallowRef<ProviderRow | undefined>(undefined);
const categoryOpen = ref(false);
const editing = shallowRef<ModelCategory | undefined>(undefined);
const removing = shallowRef<{ kind: 'provider'; row: ProviderRow } | { kind: 'category'; row: ModelCategory } | undefined>(undefined);
const removeOpen = computed({ get: () => removing.value !== undefined, set: (open) => { if (!open) { removing.value = undefined; } } });

const providers = computed(() => models.providers.value.value ?? []);
const categories = computed(() => models.categories.value.value ?? []);
const tabs = computed<readonly TabItem<ModelsTab>[]>(() => [
  { value: 'providers', label: 'Providers', count: providers.value.length },
  { value: 'models', label: 'Models', count: models.models.value.value?.filter(isLiveModel).length ?? 0 },
  { value: 'categories', label: 'Categories', count: categories.value.length },
  { value: 'roles', label: 'Roles' },
  { value: 'limits', label: 'Model limits', count: roles.limits.value.value?.length ?? 0 },
  { value: 'pools', label: 'Pools', count: models.pools.value.value?.length ?? 0 },
]);
const ready = computed(() => models.providers.value.value !== undefined);
const providerName = (model: ModelInfo): string => modelProviderName(model.provider);
/** The roles each model fills, shown beside it: systems' `ctx.ai()` sees the same list with the same roles. */
/** Who picks suggestions now (none, the score alone, until the setting is loaded or set). */
const chooser = computed(() => suggestions.decision.value.value?.value.by ?? 'none');

/** While the pools tab is open they are read again every few seconds; `now` dates each instance's wait. */
let poolsTimer: ReturnType<typeof setInterval> | undefined;
const now = ref(Date.now());

onMounted(() => { void models.load(ready.value); void zdr.load(zdr.setting.value.value !== undefined); });
watch(tab, (current) => {
  if (current === 'roles') { void models.load(true); void roles.loadRoles(roles.roles.value.value !== undefined); void suggestions.load(suggestions.decision.value.value !== undefined); void suggestions.loadSearch(suggestions.search.value.value !== undefined); void classifier.load(classifier.setting.value.value !== undefined); void images.load(images.setting.value.value !== undefined); void embedder.load(embedder.setting.value.value !== undefined); }
  if (current === 'models') { now.value = Date.now(); void roles.loadRoles(roles.roles.value.value !== undefined); void modelsSync.load(modelsSync.view.value.value !== undefined); }
  if (current === 'limits') { void roles.loadLimits(roles.limits.value.value !== undefined); }
  clearInterval(poolsTimer);
  poolsTimer = undefined;
  if (current === 'pools') {
    void roles.loadRoles(roles.roles.value.value !== undefined);
    const read = (quiet: boolean): void => { now.value = Date.now(); void models.loadPools(quiet); };
    read(models.pools.value.value !== undefined);
    poolsTimer = setInterval(() => { read(true); }, 3_000);
  }
}, { immediate: true });
onBeforeUnmount(() => { clearInterval(poolsTimer); });

async function saveRole(choice: RoleChoice): Promise<void> {
  const result = await roles.setRole(choice);
  if (!result.ok) { return; }
  roleOpen.value = false;
  toasts.ok(`${ROLE_WORDS[choice.role].label} saved`, resolvedText(result.value));
}

async function resetRole(): Promise<void> {
  const role = editingRole.value;
  if (role === undefined) { return; }
  const result = await roles.clearRole(role.role);
  if (!result.ok) { return; }
  roleOpen.value = false;
  toasts.ok(`${ROLE_WORDS[role.role].label} back to the hub default`, resolvedText(result.value));
}

watch(decisionOpen, (isOpen) => { if (isOpen && chat.sessions.items.value.length === 0) { void chat.sessions.load(); } }, { immediate: true });

async function saveDecision(value: SuggestDecision): Promise<void> {
  const result = await suggestions.save(value);
  if (!result.ok) { return; }
  decisionOpen.value = false;
  toasts.ok('Suggestions saved', decisionModelText(result.value));
}

// opened from a link on another tab, the settings are loaded too
watch(searchOpen, (isOpen) => { if (isOpen) { void suggestions.loadSearch(suggestions.search.value.value !== undefined); } }, { immediate: true });

async function saveSearch(value: SearchDecision): Promise<void> {
  const item = searchItem.value;
  if (item === undefined) { return; }
  const result = await suggestions.saveSearch(item, value);
  if (!result.ok) { return; }
  searchOpen.value = false;
  toasts.ok(`${SEARCH_ITEM_WORDS[item].title} saved`, searchDecisionText(result.value[item]));
}

async function saveClassifier(value: AutoClassifier): Promise<void> {
  const result = await classifier.save(value);
  if (!result.ok) { return; }
  classifierOpen.value = false;
  toasts.ok('Auto mode classifier saved', classifierText(result.value));
}

// opened from a link on another tab, the setting is loaded too; while open (a rebuild runs, pools work) it is read again
let embedderTimer: ReturnType<typeof setInterval> | undefined;
watch(embedderOpen, (isOpen) => {
  clearInterval(embedderTimer);
  embedderTimer = undefined;
  if (isOpen) {
    void embedder.load(embedder.setting.value.value !== undefined);
    void localSearch.load(localSearch.state.value.value !== undefined);
    embedderTimer = setInterval(() => { void embedder.load(true); void localSearch.load(true); }, 3_000);
  }
}, { immediate: true });
onBeforeUnmount(() => { clearInterval(embedderTimer); });

/** Add the Ollama system once the admin confirmed; it then starts and waits for their approval. */
async function addOllama(): Promise<void> {
  const result = await localSearch.add();
  addOllamaOpen.value = false;
  if (result.ok) { toasts.ok('The Ollama system is starting', 'Approve it here once it connects.'); } else { toasts.error("Couldn't add the Ollama system", localSearch.acting.problem.value); }
}

/** The admin approved the Ollama system: it goes live with everything it declares. */
async function approveOllama(): Promise<void> {
  const result = await localSearch.approve();
  if (result.ok) { toasts.ok('The Ollama system is live', 'Continue on its page to install Ollama and EmbeddingGemma.'); } else { toasts.error("Couldn't approve the Ollama system", localSearch.acting.problem.value); }
}

async function saveEmbedder(value: EmbedderChoice): Promise<void> {
  const result = await embedder.save(value);
  if (!result.ok) { return; }
  toasts.ok('Search model saved', embedderText(result.value));
}

// opened from a link on another tab, the setting is loaded too
watch(imagesOpen, (isOpen) => { if (isOpen) { void images.load(images.setting.value.value !== undefined); } }, { immediate: true });

async function saveImages(value: ImageEmbedding): Promise<void> {
  const result = await images.save(value);
  if (!result.ok) { return; }
  imagesOpen.value = false;
  toasts.ok('Pictures saved', imageSettingText(result.value));
}

function tryDecision(session: SessionId, text: string): void {
  void suggestions.try(session, text);
}

async function saveLimits(limits: ModelLimits): Promise<void> {
  const model = openModel.value;
  const result = await roles.setLimits(model, limits);
  if (!result.ok) { return; }
  limitsOpen.value = false;
  toasts.ok(`Limits of ${model} saved`);
}

/** Try a provider's details before saving them. */
const testProvider = (input: ProviderEdit) => models.testProvider(input);

/** Open the provider dialog: to add one, or to edit a saved one. */
function openProvider(row?: ProviderRow): void {
  editingProvider.value = row;
  providerOpen.value = true;
}

async function saveProvider(input: ProviderEdit): Promise<void> {
  const result = await models.saveProvider(input);
  if (!result.ok) { return; }
  providerOpen.value = false;
  toasts.ok(`${PROVIDER_NAME[input.provider]} saved`, `${result.value.models} models available.`);
}

function editCategory(category?: ModelCategory): void {
  editing.value = category;
  categoryOpen.value = true;
}

async function saveCategory(body: CategoryBody): Promise<void> {
  const result = await models.saveCategory(body);
  if (!result.ok) { return; }
  categoryOpen.value = false;
  toasts.ok(`Saved ${body.name}`);
}

async function confirmRemove(): Promise<void> {
  const target = removing.value;
  if (target === undefined) { return; }
  const ok = target.kind === 'provider' ? await models.removeProvider(target.row.id) : await models.removeCategory(target.row.id);
  removing.value = undefined;
  if (ok) { toasts.ok('Removed'); } else { toasts.error(models.remove.problem.value); }
}
</script>

<template>
  <AppPage title="Models" guide="models" description="Where the hub's LLM calls go, and the categories agents choose from.">
    <UiTabs v-model="tab" :tabs="tabs" label="Models" />
    <LoadState
      :loading="models.providers.loading.value" :problem="models.providers.problem.value || models.models.problem.value || models.categories.problem.value"
      :ready="ready" :empty="false" @retry="models.load()"
    >
      <RuleList v-if="tab === 'providers'" title="Providers" description="Keys are stored encrypted and never shown again, only their last four characters. Edit changes a provider's settings and keeps its keys unless you type new ones." add="Add provider" testid="providers" @add="openProvider()">
        <RuleRow
          v-for="row in providers" :key="row.id" icon="key" :title="PROVIDER_NAME[row.provider]" :detail="`${row.models} models`"
          @edit="openProvider(row)" @remove="removing = { kind: 'provider', row }"
        />
      </RuleList>
      <UiEmpty v-if="tab === 'providers' && providers.length === 0" icon="key" title="No providers yet" body="Add one so agents can call models.">
        <template #actions><UiButton variant="primary" icon="plus" @click="openProvider()">Add provider</UiButton></template>
      </UiEmpty>
      <SpendPanel v-if="tab === 'providers' && providers.length > 0" by="provider" title="Spent by provider" description="Each provider's spend so far, with its trend over the period." />
      <section v-if="tab === 'providers'" class="zdr" data-testid="zdr">
        <UiSwitch
          :model-value="zdrOn" :disabled="zdr.saving.busy.value || zdr.setting.value.value === undefined" label="Require zero data retention"
          description="Every model call (chat, decisions, embeddings, images, speech, transcription) must keep no data at its provider. Only models that can are picked; calls to any other are refused. OpenAI, Anthropic and Bedrock need their provider’s arrangement switched on; Google’s Gemini API offers none."
          data-testid="zdr-switch" @update:model-value="setZdr"
        />
        <UiBanner v-if="zdrOn && zdrProblems.length > 0" tone="danger" data-testid="zdr-problems">
          <p class="zdr-lead">These models in use can’t keep zero data retention, so calls to them are refused until they are changed:</p>
          <ul class="zdr-list">
            <li v-for="problem in zdrProblems" :key="`${problem.where}/${problem.model}`">
              <strong>{{ problem.model }}</strong> ({{ problem.where }}): {{ problem.reason }}.
              <RouterLink :to="zdrLink(problem.fix)">Change it</RouterLink>
            </li>
          </ul>
        </UiBanner>
      </section>

      <ModelsSyncCard
        v-if="tab === 'models' && modelsSync.view.value.value" :view="modelsSync.view.value.value" :now="now" :busy="modelsSync.syncing.busy.value"
        :saving="modelsSync.saving.busy.value" @sync="syncModels" @enabled="setModelsSync"
      />
      <ModelTable v-if="tab === 'models'" :provider-name="providerName" />
      <SpendPanel v-if="tab === 'models'" by="model" title="Spend by model" description="What each model cost, with its calls and tokens, from every model call (chats, subagents, summaries, background and the hub's own work). Sort to see the costliest." />

      <template v-if="tab === 'categories'">
        <RuleList title="Categories" description="An ordered list of models: the first is tried first." add="New category" testid="categories" @add="editCategory()">
          <RuleRow
            v-for="category in categories" :key="category.id" icon="sparkles" :title="category.name" :detail="category.description"
            @edit="editCategory(category)" @remove="removing = { kind: 'category', row: category }"
          >
            <template #badges><UiBadge v-for="(model, i) in category.models" :key="model" :tone="i === 0 ? 'accent' : 'neutral'">{{ model }}</UiBadge></template>
          </RuleRow>
        </RuleList>
        <UiEmpty v-if="categories.length === 0" icon="sparkles" title="No categories yet" body="Agents pick a category such as fast or careful, not a model." />
      </template>

      <LoadState
        v-if="tab === 'roles'" :loading="roles.roles.loading.value" :problem="roles.roles.problem.value" :ready="roles.roles.value.value !== undefined" :empty="false"
        @retry="roles.loadRoles()"
      >
        <UiBanner v-if="unsetCount > 0" tone="warn" data-testid="roles-unset">
          <span><strong>{{ unsetSummary(unsetCount) }}</strong>: their jobs don’t run until you choose one. They’re listed first.</span>
          <template #actions>
            <UiButton size="sm" variant="ghost" data-testid="roles-unset-show" @click="roleShow = roleShow === 'unset' ? 'all' : 'unset'">{{ roleShow === 'unset' ? 'Show every role' : 'Show only these' }}</UiButton>
          </template>
        </UiBanner>
        <RuleList title="Roles" description="The model the hub uses for each of its own jobs. Agents choose their own." testid="roles">
          <template v-if="unsetCount > 0" #tools><UiSegmented v-model="roleShow" :options="ROLE_SHOWS" label="Show roles" data-testid="roles-show" /></template>
          <RuleRow
            v-for="row in roleRows" :key="row.role" :icon="ROLE_ICON[row.role]" :title="ROLE_WORDS[row.role].label" :lead="ROLE_PITCH[row.role].powers"
            :detail="roleUnset(row) ? '' : roleDetail(row)" :warning="roleUnset(row) ? unsetText(row.role) : ''"
            :label="ROLE_WORDS[row.role].label" :removable="false" :data-role="row.role" :data-unset="roleUnset(row) ? 'true' : undefined" @edit="roleParam = row.role"
          >
            <template #more>
              <details class="role-more" data-testid="role-more">
                <summary>When it’s used, and what to pick</summary>
                <RolePitch :role="row.role" brief />
              </details>
            </template>
            <template v-if="roleUnset(row)" #action>
              <UiButton size="sm" variant="primary" icon="plus" data-testid="role-choose" @click="roleParam = row.role">Choose a model</UiButton>
            </template>
            <template #badges>
              <UiBadge v-if="roleUnset(row)" tone="warn" dot data-testid="role-unset">No model</UiBadge>
              <UiBadge v-else :tone="row.from === 'setting' ? 'accent' : 'neutral'">{{ ROLE_FROM_WORDS[row.from] }}</UiBadge>
              <UiBadge v-if="row.from !== 'none'" :tone="roleWorks(row) ? 'ok' : 'warn'">{{ roleWorks(row) ? 'Works' : 'Needs attention' }}</UiBadge>
              <UiBadge v-if="deprecatedText(roleModel(row))" tone="warn" data-testid="role-deprecated" :title="deprecatedText(roleModel(row))">Deprecated model</UiBadge>
              <UiBadge v-if="row.fallback" data-testid="role-fallback">Uses the {{ ROLE_WORDS[row.fallback.role].label }} model</UiBadge>
              <UiBadge v-if="row.choice?.role === 'dictate'">{{ row.choice.engine.engine === 'browser' ? 'In the browser' : 'By a model' }}</UiBadge>
              <UiBadge v-if="roleLanguage(row)">{{ roleLanguage(row) }}</UiBadge>
            </template>
          </RuleRow>
        </RuleList>
        <RuleList title="Suggestions" description="How the fns and context offered with a message are chosen." testid="suggestions">
          <RuleRow
            :icon="CHOOSER_WORDS[chooser].icon" title="Who picks" :detail="decisionModelText(suggestions.decision.value.value)" label="Who picks suggestions" :removable="false"
            data-testid="decision-row" :data-by="chooser" @edit="decisionOpen = true"
          >
            <template #badges><UiBadge :tone="chooser === 'none' ? 'neutral' : 'accent'">{{ CHOOSER_WORDS[chooser].label }}</UiBadge></template>
          </RuleRow>
        </RuleList>
        <RuleList title="Search" description="What the index embeds, so search finds it by meaning, and who filters search hits before they are returned." testid="search-settings">
          <RuleRow
            v-for="item in SearchItemKind.options" :key="item" :icon="SEARCH_JUDGE_WORDS[searchJudge(item)].icon" :title="SEARCH_ITEM_WORDS[item].title"
            :detail="searchDecisionText(suggestions.search.value.value?.[item])" :label="SEARCH_ITEM_WORDS[item].label" :removable="false"
            :data-testid="`search-decision-row-${item}`" :data-by="searchJudge(item)" @edit="searchParam = item"
          >
            <template #badges><UiBadge :tone="searchJudge(item) === 'none' ? 'neutral' : 'accent'">{{ SEARCH_JUDGE_WORDS[searchJudge(item)].label }}</UiBadge></template>
          </RuleRow>
          <RuleRow
            icon="search" title="Search meaning" lead="Search by meaning on Context, Resources and Data, the context and fns picked for each message, memory recall and plans. Without it, search matches words only. Free and private: EmbeddingGemma with Ollama on this machine." :detail="embedderText(embedder.setting.value.value)" label="The model search finds meaning with" :removable="false"
            data-testid="embedder-row" @edit="embedderOpen = true"
          >
            <template #badges>
              <UiBadge v-if="embedder.setting.value.value?.building" tone="accent">Rebuilding</UiBadge>
              <UiBadge v-else-if="embedder.setting.value.value" :tone="embedderWorks(embedder.setting.value.value) ? 'ok' : 'warn'">{{ embedderWorks(embedder.setting.value.value) ? 'In use' : 'Not in use' }}</UiBadge>
            </template>
          </RuleRow>
          <RuleRow
            :icon="IMAGE_USE_WORDS[imageUse].icon" title="Pictures" lead="Pictures found by what they show, in search and when context is picked." :detail="imageSettingText(images.setting.value.value)" label="Where pictures are embedded" :removable="false"
            data-testid="images-row" :data-use="imageUse" @edit="imagesOpen = true"
          >
            <template #badges>
              <UiBadge :tone="imageUse === 'off' ? 'neutral' : 'accent'">{{ IMAGE_USE_WORDS[imageUse].label }}</UiBadge>
              <UiBadge v-if="imageUse !== 'off' && images.setting.value.value" :tone="imageWorks ? 'ok' : 'warn'">{{ imageWorks ? 'In use' : 'Not in use' }}</UiBadge>
            </template>
          </RuleRow>
        </RuleList>
        <RuleList title="Chat modes" description="How a chat set to Auto decides whether a call that writes or deletes goes ahead." testid="chat-modes">
          <RuleRow
            icon="shield" title="Auto mode classifier" lead="Lets chats in Auto mode go ahead with safe changes on their own and ask only about risky ones. Without one, every call that writes or deletes waits for the person." :detail="classifierText(classifier.setting.value.value)" label="Auto mode classifier" :removable="false" data-testid="classifier-row"
            @edit="classifierOpen = true"
          >
            <template #badges><UiBadge :tone="classifier.setting.value.value?.value.model ? 'accent' : 'neutral'">{{ classifier.setting.value.value?.value.model ? 'On' : 'Off' }}</UiBadge></template>
          </RuleRow>
        </RuleList>
      </LoadState>

      <LoadState
        v-if="tab === 'pools'" :loading="models.pools.loading.value" :problem="models.pools.problem.value" :ready="models.pools.value.value !== undefined" :empty="false"
        @retry="models.loadPools()"
      >
        <ModelPools :pools="models.pools.value.value ?? []" :roles="roles.roles.value.value ?? []" :now="now" />
      </LoadState>

      <LoadState
        v-if="tab === 'limits'" :loading="roles.limits.loading.value" :problem="roles.limits.problem.value" :ready="roles.limits.value.value !== undefined"
        :empty="(roles.limits.value.value?.length ?? 0) === 0" empty-icon="cpu" empty-title="No chat models yet" empty-body="Add a provider; its chat models show here." @retry="roles.loadLimits()"
      >
        <div class="limits-bar">
          <UiInput v-model="limitText" type="search" icon="search" label="Find a model's limits" hide-label placeholder="Find a model" clearable data-testid="limits-search" />
          <UiSegmented v-model="limitShow" :options="LIMIT_SHOWS" label="Show" data-testid="limits-show" />
          <UiSwitch v-model="roles.limitsDeprecated.value" label="Show deprecated" data-testid="limits-show-deprecated" />
          <span class="limits-count" data-testid="limits-count">{{ limitRows.total === limitRows.all ? `${limitRows.all} models` : `${limitRows.total} of ${limitRows.all} models` }}</span>
        </div>
        <RuleList title="Limits" description="What prompts are budgeted against, so a small model is never sent more than it takes." testid="model-limits">
          <RuleRow
            v-for="row in limitRows.rows" :key="row.model" icon="cpu" :title="row.model" :removable="false" :label="`limits of ${row.model}`" :data-model="row.model"
            :detail="`${row.limits.contextWindow.toLocaleString()} window · ${row.limits.maxOutputTokens.toLocaleString()} reply${row.limits.reasoningTokens > 0 ? ` · ${row.limits.reasoningTokens.toLocaleString()} reasoning` : ''} · ×${row.ratio.toFixed(2)} calibration`"
            @edit="openModel = row.model"
          >
            <template #badges>
              <UiBadge v-for="field in LIMIT_FIELDS" :key="field" :tone="row.sources[field] === 'admin' ? 'accent' : 'neutral'" :title="LIMIT_WORDS[field].about">
                {{ LIMIT_WORDS[field].label }}: {{ LIMIT_SOURCE_WORDS[row.sources[field]] }}
              </UiBadge>
            </template>
          </RuleRow>
        </RuleList>
        <div v-if="limitRows.more" class="limits-more">
          <UiButton variant="ghost" data-testid="limits-more" @click="limitPages++">Show more</UiButton>
        </div>
      </LoadState>
    </LoadState>

    <ModelRoleDialog
      v-model:open="roleOpen" :role="editingRole" :models="models.models.value.value ?? []" :providers="providers" :busy="roles.save.busy.value" :problem="roles.save.problem.value"
      @save="saveRole" @reset="resetRole"
    />
    <DecisionDialog
      v-model:open="decisionOpen" :view="suggestions.decision.value.value" :models="models.models.value.value ?? []" :sessions="chat.sessions.items.value"
      :busy="suggestions.saving.busy.value" :problem="suggestions.saving.problem.value" :preview="suggestions.preview.value.value" :previewing="suggestions.preview.loading.value"
      :preview-problem="suggestions.preview.problem.value" @save="saveDecision" @try="tryDecision"
    />
    <SearchDecisionDialog
      v-if="searchItem" v-model:open="searchOpen" :item="searchItem" :view="suggestions.search.value.value?.[searchItem]" :models="models.models.value.value ?? []"
      :busy="suggestions.searchSaving.busy.value" :problem="suggestions.searchSaving.problem.value" @save="saveSearch"
    />
    <ClassifierDialog
      v-model:open="classifierOpen" :view="classifier.setting.value.value" :models="models.models.value.value ?? []" :busy="classifier.saving.busy.value"
      :problem="classifier.saving.problem.value" @save="saveClassifier"
    />
    <EmbedderDialog
      v-model:open="embedderOpen" :view="embedder.setting.value.value" :busy="embedder.saving.busy.value" :problem="embedder.saving.problem.value"
      :ollama="localSearch.state.value.value" :ollama-busy="localSearch.acting.busy.value" @save="saveEmbedder" @add-ollama="addOllamaOpen = true" @approve-ollama="approveOllama"
    />
    <ConfirmDialog
      v-model:open="addOllamaOpen" title="Add the Ollama system?" :danger="false" confirm="Add it" :busy="localSearch.acting.busy.value"
      body="It runs beside the hub and manages an Ollama in its own data folder. It installs and downloads nothing until you approve each step, and it waits for your approval before it goes live."
      @confirm="addOllama"
    />
    <ImageEmbeddingDialog
      v-model:open="imagesOpen" :view="images.setting.value.value" :busy="images.saving.busy.value" :problem="images.saving.problem.value" @save="saveImages"
    />
    <ModelLimitsDialog v-model:open="limitsOpen" :view="editingLimits" :busy="roles.save.busy.value" :problem="roles.save.problem.value" @save="saveLimits" />
    <ProviderDialog
      v-model:open="providerOpen" :editing="editingProvider?.settings" :busy="models.save.busy.value" :problem="models.save.problem.value" :test="testProvider" @save="saveProvider"
    />
    <CategoryDialog v-model:open="categoryOpen" :category="editing" :models="models.modelIds.value" :deprecated="models.deprecatedIds.value" :busy="models.save.busy.value" :problem="models.save.problem.value" @save="saveCategory" />
    <ConfirmDialog
      v-model:open="removeOpen" :title="removing?.kind === 'provider' ? 'Remove this provider?' : `Remove ${removing?.kind === 'category' ? removing.row.name : ''}?`"
      :body="removing?.kind === 'provider' ? 'Its models stop being available and its key is deleted.' : 'Agents using it fall back to the default.'"
      confirm="Remove" :busy="models.remove.busy.value" @confirm="confirmRemove"
    />
  </AppPage>
</template>

<style scoped>
.zdr { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.zdr-lead { margin: 0 0 var(--space-2); }
.zdr-list { display: grid; gap: var(--space-1); margin: 0; padding-left: var(--space-5); }
.limits-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); margin-bottom: var(--space-3); }
.limits-bar > :first-child { flex: 1 1 16rem; min-width: 0; }
.limits-count { color: var(--text-dim); font-size: var(--text-sm); }
.limits-more { display: flex; justify-content: center; margin-top: var(--space-3); }
/* a role's longer story, folded under its line so the list stays short on a phone */
.role-more { margin: 2px 0; font-size: var(--text-sm); }
.role-more summary { width: fit-content; color: var(--accent); cursor: pointer; }
.role-more summary:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-sm, 4px); }
.role-more[open] summary { margin-bottom: var(--space-2); }
</style>
