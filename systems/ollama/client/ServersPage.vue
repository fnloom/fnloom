<script setup lang="ts">
/**
 * The Ollama page (`/s/ollama/servers`, admins): every instance of the system, one at a time (`?on=` in the URL). For
 * the one shown: its server's state, address, version and last output (`ollama/status`, read quietly as the admin on
 * that instance), its installed models (`ollama/models`) with an Offer switch each (the instance's config `offered`,
 * written back with the hub's `configureSystem`), and the server's actions, Install, Start, Stop, Pull and Remove,
 * each the admin's own run (outside any chat) whose approval is answered here. A pull's progress is read again every
 * second while it runs. Get a model lists aeye's catalog (`ModelPicker`): one tap pulls a model, and once it is pulled
 * the page offers to offer it to the chat. `?pull=<model>` (the config page's Get) starts that pull on arrival, on the
 * instance `?on=` names, or the only one (with several, it asks which). On a phone the facts stack, the buttons wrap
 * and each model is a card.
 */
import { jsonOf, QualifiedName, SystemName, type EmbedderView, type EmbedPrefixes, type EmbedTask, type Json, type Remember } from '@fnloom/core';
import type { PageRuns, PageViewOf, SelectChoice } from '@fnloom/sdk';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { LOCAL_SEARCH_MODEL, OLLAMA_FNS, OLLAMA_SYSTEM, OllamaConfig, OllamaModelName, taggedModel, type InstalledModel, type OllamaContract, type OllamaStatus } from '../shared/index.ts';
import {
  abilities, actionsOf, bytes, checkedOf, embedderOf, instancesOf, offerFor, problemText, readModels, readStatus, setupModel, setupSteps, stateOf, valueOf, withOffer, type PageInstance,
} from './logic.ts';
import ModelPicker from './ModelPicker.vue';

/** How often the page reads the server again (ms); every second while a pull runs. */
const REFRESH = 5_000;
const PULLING = 1_000;

const view = defineProps<PageViewOf<OllamaContract>>();
const host = view.host;
const { Frame, Select, Button, LoadState, Empty, Badge, Banner, Approval } = host.components;

const systems = host.hub.caller('systems');
const readFn = host.hub.caller('readFn');
const configure = host.hub.caller('configureSystem');
const embedderRead = host.hub.caller('embedder');
const embedderSet = host.hub.caller('setEmbedder');

/** `?setup=search`: the setup of local search is shown (the Models page's "Set up local search" links here). */
const setup = host.query.bind('setup');
const embedder = shallowRef<EmbedderView | undefined>(undefined);
const setupRunning = ref(false);
const setupProblem = ref('');

const instances = shallowRef<PageInstance[]>([]);
const loading = ref(true);
const problem = ref('');
const on = host.query.bind('on');
const current = computed((): PageInstance | undefined => instances.value.find((i) => i.instance === on.value) ?? instances.value[0]);
const choices = computed((): SelectChoice[] => instances.value.map((i) => ({ value: i.instance, label: i.connected ? i.instance : `${i.instance} (offline)` })));

const status = shallowRef<OllamaStatus | undefined>(undefined);
const models = shallowRef<InstalledModel[]>([]);
const modelsProblem = ref('');
const busy = ref('');
/** A model just pulled and not offered yet: the page offers to offer it. */
const pulled = ref('');
/** `?pull=<model>`: a pull asked for from elsewhere (the config page's Get), started on arrival. */
const pullAsked = host.query.bind('pull');

/** The admin's own runs (no chat is made for them); their approvals are answered on this page. */
let runs: PageRuns | undefined;
const runsOf = (): PageRuns => { runs ??= host.runs({ title: () => 'Ollama' }); return runs; };
const approvals = computed(() => (busy.value === '' ? [] : runs?.approvals ?? []));
onBeforeUnmount(() => { runs?.close(); });

async function loadInstances(): Promise<void> {
  try {
    const all = await systems.call({});
    instances.value = instancesOf(all.find((s) => s.name === OLLAMA_SYSTEM));
    problem.value = '';
  } catch (error) {
    problem.value = problemText(error, 'The Ollama instances could not be read.');
  } finally {
    loading.value = false;
  }
}

/** Read the shown instance's status and models, quietly as the admin, on that instance. */
async function loadServer(): Promise<void> {
  const target = current.value;
  if (target === undefined || !target.connected || target.config === undefined) { status.value = undefined; models.value = []; return; }
  const on = target.instance;
  try {
    status.value = readStatus(await readFn.call({ fn: OLLAMA_FNS.status, args: {}, on }));
  } catch (error) {
    status.value = undefined;
    modelsProblem.value = problemText(error, 'The server could not be read.');
    return;
  }
  if (!status.value.answering) { models.value = []; modelsProblem.value = ''; return; }
  try {
    models.value = readModels(await readFn.call({ fn: OLLAMA_FNS.models, args: {}, on }));
    modelsProblem.value = '';
  } catch (error) {
    modelsProblem.value = problemText(error, 'The models could not be read.');
  }
}

watch(() => current.value?.instance, () => { void loadServer(); });
void loadInstances().then(loadServer);
host.live(() => { void loadInstances().then(loadServer); }, REFRESH);
let pullTimer: ReturnType<typeof setInterval> | undefined;
watch(() => (status.value?.pulls.length ?? 0) > 0, (pulling) => {
  clearInterval(pullTimer);
  pullTimer = pulling ? setInterval(() => { void loadServer(); }, PULLING) : undefined;
});
onBeforeUnmount(() => { clearInterval(pullTimer); });

const state = computed(() => (status.value === undefined ? undefined : stateOf(status.value.state, status.value.answering)));
const can = computed(() => actionsOf(status.value));

/** Run one of the system's fns on the shown instance as the admin; its approval waits on this page. */
async function act(fn: QualifiedName, args: Json, label: string): Promise<void> {
  const target = current.value;
  if (target === undefined || busy.value !== '') { return; }
  busy.value = label;
  try {
    const outcome = await runsOf().run(fn, args, { on: target.instance, waiting: () => { void loadServer(); } });
    if (outcome.ok) { host.notify.ok(`${label}: done`); } else { host.notify.error(`${label} didn't finish`, outcome.problem); }
  } finally {
    busy.value = '';
    await loadServer();
  }
}

async function decide(approve: boolean, remember: Remember, reason: string, answer: Json | undefined): Promise<void> {
  const approval = approvals.value[0];
  if (runs === undefined || approval === undefined) { return; }
  if (!(await runs.approve(approval, approve, remember, reason, answer))) { host.notify.error("Couldn't send your answer", runs.problem); }
}

/** Pull a model (the admin approves it on this page); once it is there, offer to offer it to the chat. */
async function pull(model: string): Promise<void> {
  const name = model.trim();
  if (name === '' || !OllamaModelName.safeParse(name).success) { host.notify.error(`${name} isn't a model name`, 'Name it as Ollama does, such as qwen3:8b.'); return; }
  pulled.value = '';
  await act(OLLAMA_FNS.pull, { model: name }, `Pull ${name}`);
  const got = models.value.find((m) => taggedModel(m.name) === taggedModel(name));
  if (got !== undefined && !got.offered) { pulled.value = got.name; }
}

/** The instance a `?pull=` lands on: the one `?on=` names, or the only one; undefined while it must be chosen. */
const pullTarget = computed((): PageInstance | undefined => (on.value !== '' || instances.value.length === 1 ? current.value : undefined));
// start an asked-for pull once its instance answers, then drop it from the URL so a refresh doesn't pull again
watch([() => pullAsked.value, pullTarget, () => status.value?.answering === true], ([asked, target, answering]) => {
  if (asked === '' || target === undefined || !answering || busy.value !== '') { return; }
  pullAsked.value = '';
  void pull(asked);
});

/** Offer a model to the chat, or stop offering it: the instance's config, written back. */
async function setOffered(model: string, offered: boolean): Promise<void> {
  const target = current.value;
  if (target?.config === undefined) { return; }
  // an embedding model is offered with the task prefixes aeye's data gives it, unless the admin sets others below
  const embeds = models.value.find((m) => m.name === model)?.capabilities.includes('embedding') === true;
  const next = withOffer(target.config, model, offered ? { decision: offerFor(target.config, model)?.decision ?? false } : undefined);
  if (!(await save(next, "Couldn't change the offer"))) { return; }
  host.notify.ok(offered ? `${model} is offered${embeds ? ' to search and the chat' : ' to the chat'}` : `${model} is no longer offered`);
  await loadInstances();
  await loadServer();
}

/** Write the shown instance's config; false (and a toast) when the hub refused it. */
async function save(next: NonNullable<PageInstance['config']>, failed: string): Promise<boolean> {
  const target = current.value;
  if (target === undefined) { return false; }
  const result = await configure.call({ system: SystemName.parse(OLLAMA_SYSTEM), instance: target.instance, config: jsonOf(next) }).catch((error: unknown) => ({ problems: [problemText(error, 'The config could not be saved.')] }));
  if ('problems' in result) { host.notify.error(failed, result.problems.join('; ')); return false; }
  return true;
}

/**
 * An offered embedding model's prefix for one task, saved when the field is left (empty: none). The first change keeps
 * the other task's prefix as aeye's data gives it.
 */
async function setPrefix(model: string, task: EmbedTask, text: string): Promise<void> {
  const target = current.value;
  const offer = offerFor(target?.config, model);
  if (target?.config === undefined || offer === undefined) { return; }
  const prefixes: EmbedPrefixes = { ...prefixesOf(model), [task]: text };
  if (await save(withOffer(target.config, model, { ...offer, prefixes }), "Couldn't change the prefix")) { await loadInstances(); }
}

/** The prefixes an offered embedding model is used with: its offer's, else aeye's data for it. */
function prefixesOf(model: string): EmbedPrefixes | undefined {
  return offerFor(current.value?.config, model)?.prefixes ?? models.value.find((m) => m.name === model)?.prefixes;
}

const embeds = (model: InstalledModel): boolean => model.capabilities.includes('embedding');

// ─── Setting up local search ─────────────────────────────────────────────────

async function loadEmbedder(): Promise<void> {
  try { embedder.value = await embedderRead.call({}); } catch { embedder.value = undefined; }
}
watch(() => setup.value, (shown) => { if (shown !== '') { void loadEmbedder(); } }, { immediate: true });

const steps = computed(() => setupSteps({ status: status.value, models: models.value, config: current.value?.config, embedder: embedder.value?.value }, LOCAL_SEARCH_MODEL));

/** Wait until a condition holds, reading the server (and the index's embedders) again between tries. */
async function until(holds: () => boolean, tries: number): Promise<boolean> {
  for (let i = 0; i < tries && !holds(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await loadServer();
    await loadEmbedder();
  }
  return holds();
}

/**
 * Do every step not done yet, in order, on the shown instance: install and start Ollama (each the admin's run, its
 * approval answered on this page), pull the model, offer it with its prefixes, and choose it as the document and query
 * embedder once the hub has it. Stops at the first step that doesn't finish, saying why.
 */
async function runSetup(): Promise<void> {
  if (setupRunning.value) { return; }
  setupRunning.value = true;
  setupProblem.value = '';
  try {
    for (const step of steps.value) {
      // read again: an earlier step may have done this one (a config whose server was already installed)
      if (steps.value.find((s) => s.id === step.id)?.done !== false) { continue; }
      const ok = await runStep(step.id);
      if (!ok) { setupProblem.value ||= `${step.label} didn't finish.`; return; }
    }
    host.notify.ok('Local search is set up', 'Everything is being embedded with it in the background; search keeps working meanwhile.');
  } finally {
    setupRunning.value = false;
    await loadEmbedder();
  }
}

async function runStep(id: ReturnType<typeof setupSteps>[number]['id']): Promise<boolean> {
  const done = (): boolean => steps.value.find((s) => s.id === id)?.done === true;
  switch (id) {
    case 'configure': {
      // the managed defaults: Ollama installed in the instance's data folder, on its own port, started with the system
      if (!(await save(OllamaConfig.parse({}), "Couldn't save the config"))) { return false; }
      await loadInstances();
      await loadServer();
      return current.value?.config !== undefined;
    }
    case 'install': await act(OLLAMA_FNS.install, {}, 'Install Ollama'); return until(done, 3);
    case 'start': await act(OLLAMA_FNS.start, {}, 'Start Ollama'); return until(done, 30);
    case 'pull': await act(OLLAMA_FNS.pull, { model: LOCAL_SEARCH_MODEL }, `Pull ${LOCAL_SEARCH_MODEL}`); return until(done, 10);
    case 'offer': {
      const model = setupModel(models.value, LOCAL_SEARCH_MODEL);
      if (model === undefined) { return false; }
      await setOffered(model.name, true);
      return until(done, 5);
    }
    case 'select': {
      const model = setupModel(models.value, LOCAL_SEARCH_MODEL);
      if (model === undefined) { return false; }
      const name = QualifiedName.parse(embedderOf(model.name));
      // the hub takes the offer up once the system declared it and its AI was rebuilt
      if (!(await until(() => embedder.value?.options.some((o) => o.embedder === name) === true, 30))) { setupProblem.value = `The hub doesn't list ${name} as an embedder yet.`; return false; }
      const result = await embedderSet.call({ document: name, query: name }).catch((error: unknown) => ({ problem: problemText(error, 'The embedder could not be set.') }));
      if (!('options' in result)) { setupProblem.value = result.problem; return false; }
      embedder.value = result;
      return true;
    }
  }
}

/** An offered model's context cap, saved when the field is left. */
async function setWindow(model: string, text: string): Promise<void> {
  const target = current.value;
  const offer = offerFor(target?.config, model);
  if (target?.config === undefined || offer === undefined) { return; }
  const value = Number(text);
  const { contextWindow: _old, ...rest } = offer;
  const next = withOffer(target.config, model, text.trim() === '' || !Number.isInteger(value) || value < 256 ? rest : { ...rest, contextWindow: value });
  const result = await configure.call({ system: SystemName.parse(OLLAMA_SYSTEM), instance: target.instance, config: jsonOf(next) }).catch((error: unknown) => ({ problems: [problemText(error, 'The config could not be saved.')] }));
  if ('problems' in result) { host.notify.error("Couldn't change the limit", result.problems.join('; ')); return; }
  await loadInstances();
}
</script>

<template>
  <Frame title="Ollama" description="Every Ollama server: its status, installed models, which are offered to the chat, and pulls." width="wide" keep-title>
    <template #actions>
      <Select v-if="choices.length > 1" v-model="on.value" :options="choices" label="Instance" hide-label data-testid="ollama-instance" />
    </template>

    <LoadState :loading="loading" :problem="problem" :ready="instances.length > 0" :empty="!loading && instances.length === 0" @retry="loadInstances">
      <template #empty>
        <Empty icon="server" title="No Ollama instances" body="Pair the ollama system on a machine; each machine or server is one instance." />
      </template>

      <section v-if="current" class="server" data-testid="ollama-server">
        <header class="head">
          <h2>{{ current.instance }}</h2>
          <Badge v-if="!current.connected" tone="neutral">Offline</Badge>
          <Badge v-else-if="state" :tone="state.tone" dot>{{ state.label }}</Badge>
        </header>

        <Banner v-if="current.connected && current.config === undefined" tone="warn" icon="warning">This instance needs its config first: where Ollama runs (managed, an existing program, or a URL).</Banner>
        <Banner v-if="status?.problem" tone="warn" icon="warning" data-testid="ollama-problem">{{ status.problem }}</Banner>

        <dl v-if="status" class="facts">
          <div><dt>Mode</dt><dd>{{ status.mode === 'managed' ? 'Installed here' : status.mode === 'binary' ? 'Existing program' : 'Runs on its own' }}</dd></div>
          <div><dt>Address</dt><dd><code>{{ status.url }}</code></dd></div>
          <div v-if="status.version"><dt>Version</dt><dd>{{ status.version }}</dd></div>
          <div v-if="status.installed"><dt>Installed</dt><dd>{{ status.installed.version }} ({{ status.installed.asset }}{{ status.installed.sha256 ? ', sha-256 checked' : '' }})</dd></div>
          <div v-if="status.modelsDir"><dt>Models folder</dt><dd><code>{{ status.modelsDir }}</code></dd></div>
          <div v-if="status.restartsLastHour > 0"><dt>Restarts this hour</dt><dd>{{ status.restartsLastHour }}</dd></div>
        </dl>

        <div v-if="status" class="buttons">
          <Button v-if="can.install" variant="secondary" icon="download" :loading="busy === 'Install Ollama'" :disabled="busy !== ''" data-testid="ollama-install" @click="act(OLLAMA_FNS.install, {}, 'Install Ollama')">{{ status.installed ? 'Install the latest' : 'Install Ollama' }}</Button>
          <Button v-if="can.start" variant="primary" icon="play" :loading="busy === 'Start Ollama'" :disabled="busy !== ''" data-testid="ollama-start" @click="act(OLLAMA_FNS.start, {}, 'Start Ollama')">Start</Button>
          <Button v-if="can.stop" variant="secondary" icon="stop" :loading="busy === 'Stop Ollama'" :disabled="busy !== ''" data-testid="ollama-stop" @click="act(OLLAMA_FNS.stop, {}, 'Stop Ollama')">Stop</Button>
          <Button v-if="setup.value === ''" variant="ghost" icon="search" data-testid="ollama-setup-open" @click="setup.value = 'search'">Set up local search</Button>
        </div>

        <section v-if="setup.value !== '' && current.connected" class="setup" data-testid="ollama-setup">
          <h3>Local search</h3>
          <p class="dim">Search by meaning with {{ LOCAL_SEARCH_MODEL }} on this machine: free, private, about 620 MB. Each step that changes the server asks you first.</p>
          <ol class="steps">
            <li v-for="step in steps" :key="step.id" :class="{ done: step.done }" :data-testid="`ollama-setup-${step.id}`">
              <Badge :tone="step.done ? 'ok' : 'neutral'" dot>{{ step.done ? 'Done' : 'To do' }}</Badge> {{ step.label }}
            </li>
          </ol>
          <Banner v-if="setupProblem" tone="warn" icon="warning" data-testid="ollama-setup-problem">{{ setupProblem }}</Banner>
          <p v-if="embedder?.building" class="dim" data-testid="ollama-setup-building">
            Embedding everything with it: {{ embedder.building.items - embedder.building.pending }} of {{ embedder.building.items }}
            <progress :value="embedder.building.items - embedder.building.pending" :max="Math.max(1, embedder.building.items)" />
          </p>
          <div class="buttons">
            <Button variant="primary" icon="play" :loading="setupRunning" :disabled="setupRunning || busy !== '' || status === undefined || steps.every((s) => s.done)" data-testid="ollama-setup-run" @click="runSetup">
              {{ steps.every((s) => s.done) ? 'All set' : 'Set it up' }}
            </Button>
            <Button variant="ghost" :disabled="setupRunning" @click="setup.value = ''">Close</Button>
          </div>
        </section>

        <Approval v-for="approval in approvals" :key="approval.id" :approval="approval" in-chat description="This changes the Ollama server on this machine." @decide="decide" />

        <div v-for="item in status?.pulls ?? []" :key="item.model" class="pull" data-testid="ollama-pull-progress">
          <span>{{ item.model }}: {{ item.status }}</span>
          <progress :value="item.fraction" max="1" />
          <span v-if="item.total > 0" class="dim">{{ bytes(item.completed) }} of {{ bytes(item.total) }}</span>
        </div>

        <Banner v-if="pullAsked.value !== '' && pullTarget === undefined && instances.length > 1" tone="accent" icon="download" data-testid="ollama-pull-which">
          Choose the server to pull {{ pullAsked.value }} on (above), then
          <Button size="sm" variant="secondary" :disabled="busy !== '' || !status?.answering" @click="on.value = current.instance">pull it on {{ current.instance }}</Button>
        </Banner>
        <Banner v-if="pulled !== ''" tone="ok" icon="check" data-testid="ollama-pulled">
          {{ pulled }} is ready.
          <Button size="sm" variant="primary" :disabled="busy !== ''" data-testid="ollama-pulled-offer" @click="setOffered(pulled, true).then(() => { pulled = ''; })">Offer it to the chat</Button>
          <Button size="sm" variant="ghost" @click="pulled = ''">Not now</Button>
        </Banner>

        <h3>Models</h3>
        <p v-if="modelsProblem" class="dim">{{ modelsProblem }}</p>
        <p v-else-if="status && !status.answering" class="dim">The server isn't answering, so its models can't be listed.</p>
        <table v-else-if="models.length > 0" class="models" data-testid="ollama-models">
          <thead><tr><th>Model</th><th>Size</th><th>Details</th><th>Offered</th><th>Context cap</th><th /></tr></thead>
          <tbody>
            <tr v-for="model in models" :key="model.name">
              <td class="name" data-label="Model"><strong>{{ model.name }}</strong></td>
              <td data-label="Size">{{ bytes(model.size) }}</td>
              <td class="dim details" data-label="Details">{{ [model.family, model.parameters, model.quantization].filter(Boolean).join(' · ') }}<br>{{ abilities(model) }}</td>
              <td data-label="Offered"><input type="checkbox" :checked="model.offered" :aria-label="`Offer ${model.name} to the chat`" :disabled="busy !== ''" @change="setOffered(model.name, checkedOf($event))"></td>
              <td :data-label="model.offered ? 'Context cap' : ''" class="settings">
                <input v-if="model.offered" class="cap" type="number" min="256" :value="offerFor(current.config, model.name)?.contextWindow ?? ''" :placeholder="String(model.servedWindow)" :aria-label="`Most context for ${model.name}`" @change="setWindow(model.name, valueOf($event))">
                <div v-if="model.offered && embeds(model)" class="prefixes" :data-testid="`ollama-prefixes-${model.name}`">
                  <label>Document prefix <input :value="prefixesOf(model.name)?.document ?? ''" placeholder="none" @change="setPrefix(model.name, 'document', valueOf($event))"></label>
                  <label>Query prefix <input :value="prefixesOf(model.name)?.query ?? ''" placeholder="none" @change="setPrefix(model.name, 'query', valueOf($event))"></label>
                </div>
              </td>
              <td class="remove"><Button variant="ghost" size="sm" icon="trash" :disabled="busy !== ''" @click="act(OLLAMA_FNS.remove, { model: model.name }, `Remove ${model.name}`)">Remove</Button></td>
            </tr>
          </tbody>
        </table>
        <p v-else-if="status?.answering" class="dim">No models yet: get one below.</p>

        <section v-if="status?.answering" class="get" data-testid="ollama-get">
          <h3>Get a model</h3>
          <p class="dim">Models Ollama can pull, with their sizes and what each is for. Get asks you first, then downloads it here.</p>
          <ModelPicker :installed="models" :memory="status.memory" :busy="busy !== ''" :pulling="status.pulls.map((p) => p.model)" @get="pull" />
        </section>

        <details v-if="status && status.output.length > 0" class="output">
          <summary>Server output</summary>
          <pre>{{ status.output.slice(-40).join('\n') }}</pre>
        </details>
      </section>
    </LoadState>
  </Frame>
</template>

<style scoped>
.server { display: grid; gap: var(--space-3); min-width: 0; max-width: 100%; }
.server > * { min-width: 0; }
.head { display: flex; align-items: center; gap: var(--space-2); }
.head h2 { margin: 0; font-size: var(--text-lg, 1.125rem); }
.facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr)); gap: var(--space-2); margin: 0; }
.facts dt { color: var(--text-dim); font-size: var(--text-sm); }
.facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.facts code { overflow-wrap: anywhere; word-break: break-all; }
.buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.pull { display: grid; grid-template-columns: minmax(0, 1fr) minmax(8rem, 2fr) auto; gap: var(--space-2); align-items: center; overflow-wrap: anywhere; }
.pull progress { width: 100%; }
.models { width: 100%; border-collapse: collapse; }
.models th, .models td { text-align: left; padding: var(--space-2); border-bottom: 1px solid var(--border); vertical-align: top; }
.cap { width: 7rem; }
.prefixes { display: grid; gap: var(--space-1); margin-top: var(--space-1); font-size: var(--text-sm); }
.prefixes input { width: 100%; min-width: 0; }
.get { display: grid; gap: var(--space-2); min-width: 0; }
.get h3 { margin: 0; }
.setup { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius, 8px); }
.steps { margin: 0; padding-left: var(--space-4); display: grid; gap: var(--space-1); }
.steps .done { color: var(--text-dim); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.output pre { white-space: pre-wrap; max-height: 20rem; overflow: auto; font-size: var(--text-sm); }
h3 { margin: var(--space-3) 0 0; font-size: var(--text-md, 1rem); }
/* a phone: the facts in one column, a pull's bar under its name, and each model a card (name, size, offered, then its settings) */
@media (max-width: 759.98px) {
  .facts { grid-template-columns: minmax(0, 1fr); }
  .pull { grid-template-columns: minmax(0, 1fr); }
  .models, .models tbody, .models tr, .models td { display: block; width: 100%; }
  .models thead { display: none; }
  .models tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-2); padding: var(--space-2) var(--space-3); margin-bottom: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius, 8px); background: var(--surface-2); }
  .models td { padding: 0; border: 0; min-width: 0; overflow-wrap: anywhere; }
  .models td.name { grid-column: 1 / -1; }
  .models td.details, .models td.settings { grid-column: 1 / -1; }
  .models td[data-label]:not([data-label=""]):not(.name)::before { content: attr(data-label) ": "; color: var(--text-dim); font-size: var(--text-sm); }
  .models td.settings::before { display: block; }
  .models .cap { width: 100%; }
  .models td.remove { grid-column: 1 / -1; }
}
</style>
