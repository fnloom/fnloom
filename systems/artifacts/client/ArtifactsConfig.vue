<script setup lang="ts">
/**
 * The artifacts system's config page, drawn with the SDK's config kit. artifacts needs nothing to start: a first run
 * says so. The page checks that its renderers (diagrams, PDF, pictures) work on this machine, sets whether diagrams are
 * drawn with the web system's browser and how wide pictures are, and under Advanced how much the chat reads at once,
 * how big an artifact may be and how many problems a check lists. Each empty field keeps the machine's setting, which
 * artifacts is asked for and shown.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigNumber, ConfigPage, ConfigSection, ConfigStart, ConfigToggle } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, onMounted, ref, watch } from 'vue';
import type { artifacts, EvalModelChoicesValue } from '../shared/index.ts';
import {
  artifactsProblems, EMPTY_CONFIG, EVAL_ROLES, evalModelOptions, renderersOutcome, USUAL_SETTINGS, withEvalModel, withField, type ArtifactsConfigDraft, type MachineSettings,
} from './config.ts';

const props = defineProps<ConfigViewOf<typeof artifacts>>();

/** Whether nothing was saved yet: a first run (whose empty config the page saves as it is). */
const firstRun = props.config === undefined;
const config = computed((): ArtifactsConfigDraft => props.config ?? EMPTY_CONFIG);
function set<K extends keyof ArtifactsConfigDraft>(key: K, value: ArtifactsConfigDraft[K]): void {
  props.change(withField(config.value, key, value));
}

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => artifactsProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the machine's settings: what an empty field keeps ──
const machine = ref<MachineSettings>(USUAL_SETTINGS);
onMounted(async () => {
  try { machine.value = await props.system.send.artifact_defaults({}).result; } catch { /* the usual settings stay shown */ }
});

// ── the bulk work's models: each role's choices, with what an empty one uses ──
const evalModels = ref<EvalModelChoicesValue>();
onMounted(async () => {
  try { evalModels.value = await props.system.send.eval_models({}).result; } catch { /* only the usual one and what is saved can be chosen */ }
});

async function checkRenderers(): Promise<CheckOutcome> {
  return renderersOutcome(await props.system.send.check_renderers({}).result);
}

const useBrowser = computed({
  get: () => config.value.useBrowser ?? machine.value.useBrowser,
  set: (on: boolean) => { set('useBrowser', on === machine.value.useBrowser ? undefined : on); },
});
const advancedOpen = ref(config.value.readLines !== undefined || config.value.maxSource !== undefined || config.value.checkProblems !== undefined);
</script>

<template>
  <ConfigPage :problems="own" testid="artifacts-config">
    <ConfigStart
      v-if="firstRun" title="Start here: nothing to set up" icon="file"
      body="artifacts keeps the documents, diagrams, sheets, decks and pages people make in the chat, and turns them into PDFs, pictures and files to download."
      :steps="['Check that the renderers work on this machine.', 'Save to keep this machine’s usual settings, or change them below first.']"
    />

    <ConfigSection title="Drawing" about="How artifacts become pictures, PDFs and files." icon="image" testid="artifacts-drawing">
      <ConfigCheck :run="checkRenderers" label="Check the renderers" success="Works" failure="Not working" about="Draws a tiny diagram, PDF page and picture here." testid="artifacts-check" />
      <ConfigToggle
        v-model="useBrowser" label="Draw diagrams with a browser"
        help="Uses the web system’s browser when it is connected: every kind of diagram, at its best. Off: only the built-in renderer, which draws fewer kinds."
        testid="artifacts-browser"
      />
      <ConfigNumber
        v-if="useBrowser" :model-value="config.browserTimeout" label="The browser may take" help="For one diagram or page." kind="duration" :fallback="machine.browserTimeout" :min="1000" :max="60000"
        :problem="at('browserTimeout')" testid="artifacts-browser-timeout" @update:model-value="set('browserTimeout', $event)"
      />
      <ConfigNumber
        :model-value="config.renderWidth" label="Picture width" help="When the request names none." suffix="pixels" :fallback="machine.renderWidth" :min="400" :max="1600"
        :problem="at('renderWidth')" testid="artifacts-width" @update:model-value="set('renderWidth', $event)"
      />
    </ConfigSection>

    <ConfigSection
      title="Work done by a model" icon="sparkles"
      about="A model can read an imported file’s scanned pages, tidy its structure, and work through a sheet’s rows, a document’s sections or a deck’s slides."
      testid="artifacts-reading"
    >
      <ConfigNumber
        :model-value="config.askOver" label="Ask first over" help="The person agrees before a model does work estimated over this. 0 asks every time." suffix="dollars" :fallback="machine.askOver" :min="0" :max="1000"
        :problem="at('askOver')" testid="artifacts-ask-over" @update:model-value="set('askOver', $event)"
      />
    </ConfigSection>

    <ConfigSection
      title="Models for bulk work" about="Which models work through rows, sections, pages and slides when the chat asks one thing about all of them. Only artifacts uses these."
      icon="sparkles" testid="artifacts-eval-models"
    >
      <ConfigChoice
        v-for="role in EVAL_ROLES" :key="role.key" :model-value="config.evalModels?.[role.key] ?? ''" :label="role.label" :help="role.help" look="select"
        :options="evalModelOptions(role.key, evalModels, config.evalModels?.[role.key])" :testid="`artifacts-eval-${role.key}`"
        @update:model-value="set('evalModels', withEvalModel(config.evalModels, role.key, $event))"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How much the chat reads at once, how big an artifact may be, and how many problems a check lists." testid="artifacts-advanced">
      <ConfigNumber
        :model-value="config.readLines" label="Lines read at once" help="When the chat names no limit." suffix="lines" :fallback="machine.readLines" :min="10" :max="2000"
        :problem="at('readLines')" testid="artifacts-read-lines" @update:model-value="set('readLines', $event)"
      />
      <ConfigNumber
        :model-value="config.maxSource" label="Largest artifact" help="A bigger one is refused, with a note to split it." suffix="characters" :fallback="machine.maxSource" :min="1000" :max="5000000"
        :problem="at('maxSource')" testid="artifacts-max-source" @update:model-value="set('maxSource', $event)"
      />
      <ConfigNumber
        :model-value="config.checkProblems" label="Problems a check lists" help="Errors first; the rest are counted." suffix="problems" :fallback="machine.checkProblems" :min="1" :max="50"
        :problem="at('checkProblems')" testid="artifacts-check-problems" @update:model-value="set('checkProblems', $event)"
      />
    </ConfigAdvanced>
  </ConfigPage>
</template>
