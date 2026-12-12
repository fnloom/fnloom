<script setup lang="ts">
/**
 * The Ollama config page, drawn with the SDK's config kit: how this machine gets Ollama (installed for it, the program
 * already here, or a server elsewhere), found with Look for Ollama and checked with Check Ollama, which also lists the
 * models the server has; the models offered to the chat, each named, tried with Test this model, and its limits; and
 * under Advanced the port, who may reach it, how long models stay loaded, the context size and the models folder. Each
 * offered model is typed or picked from the installed ones and aeye's catalog, with a hint when the name is a slip
 * (`embeddinggemma-300m` → `embeddinggemma`) or nothing Ollama is known to have; Get a model lists the catalog, and Get
 * opens the Ollama page, which pulls it (a config page runs no fns). A first run says where to start. The page saves; this only hands the draft back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import {
  ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigField, ConfigList, ConfigNumber, ConfigPage, ConfigSection, ConfigStart, ConfigText, ConfigToggle,
} from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { OLLAMA_PAGE, OLLAMA_SYSTEM, taggedModel, type FoundOllama, type OllamaConfigInput, type ServerCheck } from '../shared/index.ts';
import { nameHint, offerChoices } from './catalog.ts';
import ModelPicker from './ModelPicker.vue';
import {
  cleanOffer, DEFAULT_PORT, EMPTY_CONFIG, HOST_OPTIONS, isOffered, MODE_OPTIONS, modelLine, newOffer, offersOf, ollamaProblems, serverInput, serverOf,
  serverOutcome, testOutcome, withMode, withOffer, type OfferInput, type ServerFields,
} from './config.ts';
import type { ollama } from '../shared/index.ts';

const props = defineProps<ConfigViewOf<typeof ollama>>();
const { Button, Badge, Select } = useConfigParts();

const config = computed((): OllamaConfigInput => props.config ?? EMPTY_CONFIG);
// nothing saved yet: Ollama installed for this instance is a whole config already, which the page saves as it stands
const firstRun = props.config === undefined;
function set(patch: Partial<OllamaConfigInput>): void {
  props.change({ ...config.value, ...patch });
}

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => ollamaProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the server ──
const server = computed((): ServerFields => serverOf(config.value));
function setServer(patch: Partial<ServerFields>): void {
  set({ server: serverInput({ ...server.value, ...patch }) });
}
const mode = computed({ get: (): string => server.value.mode, set: (next: string) => { if (next === 'managed' || next === 'binary' || next === 'url') { set({ server: withMode(server.value, next) }); known.value = undefined; } } });
const text = (field: 'version' | 'path' | 'modelsDir' | 'url' | 'keepAlive') => computed({
  get: () => server.value[field] ?? '',
  set: (next: string) => { setServer({ [field]: field === 'url' ? next : next.trim() === '' ? undefined : next }); },
});
const version = text('version');
const path = text('path');
const modelsDir = text('modelsDir');
const url = text('url');
const keepAlive = text('keepAlive');
const autoStart = computed({ get: () => server.value.autoStart ?? true, set: (on: boolean) => { setServer({ autoStart: on ? undefined : false }); } });
const host = computed({ get: () => server.value.host ?? '127.0.0.1', set: (next: string) => { setServer({ host: next === '127.0.0.1' ? undefined : next }); } });
const hostOptions = computed(() => (HOST_OPTIONS.some((option) => option.value === host.value) ? HOST_OPTIONS : [...HOST_OPTIONS, { value: host.value, label: host.value, about: 'The address this config names.' }]));
const serverOk = computed(() => Object.keys(own.value).every((key) => !key.startsWith('server')));

/** The server setting with its defaults, as the checks take it. */
function serverForCheck() {
  const s = server.value;
  if (s.mode === 'url') { return { mode: 'url' as const, url: (s.url ?? '').trim() }; }
  const runs = { port: s.port ?? DEFAULT_PORT, host: s.host ?? '127.0.0.1', autoStart: s.autoStart ?? true, ...(s.contextLength === undefined ? {} : { contextLength: s.contextLength }), ...(s.keepAlive === undefined ? {} : { keepAlive: s.keepAlive }) };
  return s.mode === 'managed'
    ? { mode: 'managed' as const, version: s.version ?? 'latest', ...runs }
    : { mode: 'binary' as const, ...(s.path === undefined ? {} : { path: s.path }), ...(s.modelsDir === undefined ? {} : { modelsDir: s.modelsDir }), ...runs };
}

// ── finding Ollama on this machine ──
const found = ref<FoundOllama | undefined>(undefined);
const finding = ref(false);
const findProblem = ref('');
async function find(): Promise<void> {
  finding.value = true;
  findProblem.value = '';
  try {
    found.value = await props.system.send.find_ollama({}).result;
  } catch (error) {
    findProblem.value = error instanceof Error && error.message !== '' ? error.message : 'Ollama couldn’t be looked for now.';
  } finally {
    finding.value = false;
  }
}
const foundNothing = computed(() => found.value !== undefined && (mode.value === 'binary' ? found.value.binaries.length === 0 : found.value.servers.length === 0));

// ── checking it, which also lists its models ──
const known = ref<ServerCheck | undefined>(undefined);
async function checkServer(): Promise<CheckOutcome> {
  known.value = undefined;
  const checked = await props.system.send.check_server({ server: serverForCheck() }).result;
  known.value = checked;
  return serverOutcome(checked);
}

// ── the models offered ──
const offers = computed({ get: () => offersOf(config.value), set: (next: readonly OfferInput[]) => { set({ offered: next.map((offer) => (offer.model === '' ? offer : cleanOffer(offer))) }); } });
function offer(model: string): void {
  set({ offered: withOffer(offersOf(config.value), model) });
}
const notOffered = computed(() => (known.value?.models ?? []).filter((model) => !isOffered(offersOf(config.value), model.name)));
const installed = (model: string) => known.value?.models.find((m) => model.trim() !== '' && taggedModel(m.name) === taggedModel(model.trim()));
const isEmbedding = (item: OfferInput): boolean => item.prefixes !== undefined || installed(item.model)?.capabilities.includes('embedding') === true;
const testable = (index: number, item: OfferInput): boolean => item.model.trim() !== '' && problemAt(own.value, `offered.${String(index)}.model`) === '' && serverOk.value;
const test = (model: string) => async (): Promise<CheckOutcome> => testOutcome(await props.system.send.test_model({ server: serverForCheck(), model: model.trim() }).result);
// the model field's picks (installed first, then the catalog) and its hint; Check Ollama tells which are installed
const choices = computed(() => [{ value: '', label: 'Pick a model…' }, ...offerChoices(known.value?.models).map((c) => ({ value: c.value, label: `${c.value} (${c.label})` }))]);
const hintOf = (item: OfferInput) => nameHint(item.model, known.value?.models);

/** Get a model: the Ollama page pulls it (with an admin's approval), opened beside this page so the draft stays. */
function getModel(name: string): void {
  window.open(`/s/${OLLAMA_SYSTEM}/${OLLAMA_PAGE}?pull=${encodeURIComponent(name)}`, '_blank', 'noopener');
}

function prefix(item: OfferInput, field: 'document' | 'query', next: string): OfferInput {
  return { ...item, prefixes: { ...item.prefixes, [field]: next } };
}

const advancedOpen = ref(server.value.mode !== 'url' && (server.value.port !== undefined || server.value.host !== undefined || server.value.keepAlive !== undefined || server.value.contextLength !== undefined || server.value.modelsDir !== undefined));
</script>

<template>
  <ConfigPage :problems="own" testid="ollama-config">
    <ConfigStart
      v-if="firstRun" title="Start here: get Ollama running on this machine"
      body="Ollama runs AI models on your own machine: free, private, and no keys to set up. Chats can then pick the models you offer here."
      :steps="['Choose how this machine gets Ollama. “Install it for me” is the easiest.', 'Save, then install and start it on the Ollama page, and pull a model or two there.', 'Come back, Check Ollama, and offer the models the chat may use.']"
    />

    <ConfigSection title="Ollama" about="The program that runs the models, and where it is." icon="server" testid="ollama-server">
      <ConfigChoice v-model="mode" label="How this machine gets it" :options="MODE_OPTIONS" look="cards" testid="ollama-mode" />

      <ConfigText
        v-if="mode === 'managed'" v-model="version" label="Version" mono placeholder="latest" :problem="at('server.version')"
        help="“latest” follows new releases when it is installed again; a version such as 0.12.3 stays on it." testid="ollama-version"
      />
      <ConfigText
        v-if="mode === 'binary'" v-model="path" label="The Ollama program" mono placeholder="Found by itself" :problem="at('server.path')"
        help="Left empty: the first one found on this machine. Look for Ollama below to pick one." testid="ollama-path"
      />
      <ConfigText
        v-if="mode === 'url'" v-model="url" label="Address" type="url" mono placeholder="http://192.168.1.20:11434" required :problem="at('server.url')"
        help="Where that Ollama answers: the machine and port, nothing after." testid="ollama-url"
      />

      <ConfigField
        v-if="mode !== 'managed'" :label="mode === 'binary' ? 'Ollama programs on this machine' : 'Ollama servers that answer here'" stack testid="ollama-find"
        :help="mode === 'binary' ? 'Looks in the usual places without running anything.' : 'Looks for an Ollama already running on this machine.'"
      >
        <div class="find">
          <component :is="Button" variant="secondary" size="sm" icon="search" :loading="finding" data-testid="ollama-find-run" @click="find">Look for Ollama</component>
          <span v-if="foundNothing" class="dim" data-testid="ollama-found-none">{{ mode === 'binary' ? 'No Ollama program was found. Install it from ollama.com, or choose “Install it for me”.' : 'None answers on this machine.' }}</span>
          <span v-if="findProblem !== ''" class="problem" role="alert">{{ findProblem }}</span>
        </div>
        <ul v-if="found !== undefined && !foundNothing" class="picks" data-testid="ollama-found">
          <template v-if="mode === 'binary'">
            <li v-for="binary in found.binaries" :key="binary.path" class="pick">
              <span class="pick-words"><code>{{ binary.path }}</code><span class="dim">{{ binary.source === 'path' ? 'on the PATH' : binary.source === 'managed' ? 'installed by fnloom' : 'where Ollama installs it' }}</span></span>
              <component :is="Badge" v-if="path === binary.path" tone="ok" dot>In use</component>
              <component :is="Button" v-else size="sm" variant="ghost" @click="path = binary.path">Use this</component>
            </li>
          </template>
          <template v-else>
            <li v-for="answering in found.servers" :key="answering.url" class="pick">
              <span class="pick-words"><code>{{ answering.url }}</code><span class="dim">Ollama {{ answering.version }}</span></span>
              <component :is="Badge" v-if="url === answering.url" tone="ok" dot>In use</component>
              <component :is="Button" v-else size="sm" variant="ghost" @click="url = answering.url">Use this</component>
            </li>
          </template>
        </ul>
      </ConfigField>

      <ConfigToggle
        v-if="mode !== 'url'" v-model="autoStart" label="Start it with fnloom" testid="ollama-autostart"
        :help="autoStart ? 'It starts whenever this system does (once installed), and again if it crashes.' : 'It only runs once someone starts it on the Ollama page.'"
      />
      <ConfigCheck
        :run="checkServer" label="Check Ollama" success="Running" about="Says whether it is installed and running, and lists its models." :disabled="!serverOk"
        wait-for="Fix the setting above first." testid="ollama-check"
      />
    </ConfigSection>

    <ConfigSection title="Models offered to the chat" about="The models people may pick in a chat. The rest stay hidden." icon="cpu" testid="ollama-offered">
      <template #status><component :is="Badge" v-if="offers.length > 0" tone="neutral">{{ offers.length }} offered</component></template>
      <ConfigList
        v-model:items="offers" :make="newOffer" add-label="Offer a model by name" empty-text="No models offered yet: the chat can’t use any of this Ollama’s models."
        :item-name="(item: OfferInput) => item.model || 'new model'" testid="ollama-offer-list"
      >
        <template #head="{ item }">
          <span class="head">
            <code>{{ item.label || item.model || 'New model' }}</code>
            <component :is="Badge" v-if="item.model !== '' && isEmbedding(item)" tone="accent">Search</component>
            <component :is="Badge" v-else-if="installed(item.model) !== undefined" tone="neutral">Chat</component>
          </span>
        </template>
        <template #item="{ item, index, update }">
          <ConfigText
            :model-value="item.model" label="Model" mono placeholder="qwen3:8b" required :problem="at(`offered.${index}.model`)"
            help="As Ollama names it, with its tag. It must be pulled on this Ollama to show up." :testid="`ollama-offer-model-${index}`"
            @update:model-value="update({ ...item, model: $event })"
          />
          <div class="model-pick">
            <component
              :is="Select" model-value="" :options="choices" label="Pick a model" hide-label size="sm" :data-testid="`ollama-offer-pick-${index}`"
              @update:model-value="($event: string) => { if ($event !== '') { update({ ...item, model: $event }); } }"
            />
            <p v-if="hintOf(item).tone !== 'none'" :class="['hint', hintOf(item).tone]" :data-testid="`ollama-offer-hint-${index}`">
              {{ hintOf(item).text }}
              <component :is="Button" v-if="hintOf(item).fix" size="sm" variant="ghost" :data-testid="`ollama-offer-fix-${index}`" @click="update({ ...item, model: hintOf(item).fix ?? item.model })">Use {{ hintOf(item).fix }}</component>
            </p>
          </div>
          <ConfigText
            :model-value="item.label ?? ''" label="Name in the model picker" :placeholder="item.model || 'Its own name'" help="Left empty: the model’s own name."
            :testid="`ollama-offer-label-${index}`" @update:model-value="update({ ...item, label: $event })"
          />
          <ConfigCheck
            :run="test(item.model)" label="Test this model" success="Works" failure="Failed" about="Asks it one small thing. The first time can take a while: the model loads."
            :disabled="!testable(index, item)" :wait-for="serverOk ? 'Name the model first.' : 'Fix Ollama’s setting above first.'" :testid="`ollama-offer-test-${index}`"
          />
          <ConfigAdvanced title="Limits" summary="How much it reads and writes, and what else it does." :testid="`ollama-offer-more-${index}`">
            <ConfigNumber
              :model-value="item.contextWindow" label="Most context" help="The most text sent to it at once. Blank: what Ollama serves it with." suffix="tokens" :min="256" :max="1048576"
              :problem="at(`offered.${index}.contextWindow`)" :testid="`ollama-offer-window-${index}`" @update:model-value="update({ ...item, contextWindow: $event })"
            />
            <ConfigNumber
              :model-value="item.maxOutput" label="Longest answer" help="Blank: no limit of its own." suffix="tokens" :min="1"
              :testid="`ollama-offer-output-${index}`" @update:model-value="update({ ...item, maxOutput: $event })"
            />
            <ConfigToggle
              :model-value="item.decision === true" label="Answers quick yes/no checks" help="Lets fnloom use it for small decisions, even if Ollama doesn’t list that."
              :testid="`ollama-offer-decision-${index}`" @update:model-value="update({ ...item, decision: $event })"
            />
            <template v-if="isEmbedding(item)">
              <ConfigText
                :model-value="item.prefixes?.document ?? ''" label="Text before stored documents" mono placeholder="From the model’s card"
                help="Some search models want a prefix. Left empty: the one its model card gives." @update:model-value="update(prefix(item, 'document', $event))"
              />
              <ConfigText
                :model-value="item.prefixes?.query ?? ''" label="Text before searches" mono placeholder="From the model’s card" @update:model-value="update(prefix(item, 'query', $event))"
              />
            </template>
          </ConfigAdvanced>
        </template>
      </ConfigList>

      <div class="on-server" data-testid="ollama-on-server">
        <template v-if="known === undefined">
          <p class="dim">Check Ollama above to pick from the models it has. Get a model below to pull a new one.</p>
        </template>
        <template v-else-if="known.models.length === 0">
          <p class="dim">{{ known.answering ? 'This Ollama has no models yet: get one below (qwen3:8b for chat, embeddinggemma for search).' : 'Its models show here once it is running.' }}</p>
        </template>
        <template v-else>
          <span class="lead">On this Ollama</span>
          <ul class="picks">
            <li v-for="model in known.models" :key="model.name" class="pick">
              <span class="pick-words"><code>{{ model.name }}</code><span class="dim">{{ modelLine(model) }}</span></span>
              <component :is="Badge" v-if="!notOffered.includes(model)" tone="ok" dot>Offered</component>
              <component :is="Button" v-else size="sm" variant="secondary" icon="plus" :data-testid="`ollama-offer-${model.name}`" @click="offer(model.name)">Offer</component>
            </li>
          </ul>
        </template>
      </div>
    </ConfigSection>

    <ConfigSection title="Get a model" about="Models Ollama can pull, with their sizes and what each is for. Get opens the Ollama page, which pulls it once you approve." icon="download" testid="ollama-get">
      <p v-if="known === undefined" class="dim">Check Ollama above to see which are installed already and what fits this machine.</p>
      <ModelPicker :installed="known?.models" :memory="known?.memory" get-label="Get" @get="getModel" />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="Its port, who can reach it, how long models stay loaded, the context size and the models folder." testid="ollama-advanced">
      <p v-if="mode === 'url'" class="dim">Nothing here for an Ollama running elsewhere: its own settings decide.</p>
      <template v-else>
        <ConfigNumber
          :model-value="server.port" label="Port" help="Not Ollama’s usual 11434, so one already running there is left alone." :fallback="DEFAULT_PORT" :min="1024" :max="65535"
          :problem="at('server.port')" testid="ollama-port" @update:model-value="setServer({ port: $event })"
        />
        <ConfigChoice v-model="host" label="Who can reach it" :options="hostOptions" look="cards" testid="ollama-host" />
        <ConfigText
          v-model="keepAlive" label="Keep a model loaded for" mono placeholder="5m" :problem="at('server.keepAlive')"
          help="After its last answer: 30s, 5m, 1h, or -1 for always. Longer is faster, but holds memory." testid="ollama-keep-alive"
        />
        <ConfigNumber
          :model-value="server.contextLength" label="Context size" help="For models that set none themselves. Blank: Ollama’s own (often 4,096)." suffix="tokens" :min="256" :max="1048576"
          :problem="at('server.contextLength')" testid="ollama-context" @update:model-value="setServer({ contextLength: $event })"
        />
        <ConfigText
          v-if="mode === 'binary'" v-model="modelsDir" label="Models folder" mono placeholder="This instance’s own folder"
          help="Where its models are kept. Point it at an existing Ollama’s folder to share models with it." testid="ollama-models-dir"
        />
      </template>
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.find { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.picks { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.pick { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.pick-words { display: grid; gap: 2px; min-width: 0; }
.pick-words code { font-family: var(--font-mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
/* a long model name is cut, its kind's chip kept whole */
.head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; max-width: 100%; }
.head > :not(code) { flex: none; }
.head code { min-width: 0; overflow: hidden; font-family: var(--font-mono); text-overflow: ellipsis; }
.on-server { display: grid; gap: var(--space-2); }
.lead { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.problem { color: var(--danger); font-size: var(--text-sm); }
.model-pick { display: grid; gap: var(--space-1); min-width: 0; }
.hint { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.hint.ok { color: var(--text-dim); }
.hint.fix, .hint.warn { color: var(--warn, var(--text)); }
</style>
