<script setup lang="ts">
/**
 * The embedder's config page, drawn with the SDK's config kit: where the EmbeddingGemma service runs (its usual
 * place, or an address typed here), a Check that asks the service what it runs (model, where, vector size, batch
 * size), what the service is for, and under Advanced the machine settings that tune it. The page saves; this only
 * hands the draft back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigPage, ConfigSection, ConfigStart, ConfigText } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { EMPTY_CONFIG, embedderProblems, serviceOutcome, USUAL_URL, WHERE_OPTIONS, whereOf, type EmbedderConfigValue } from './config.ts';
import type { embedderSystem } from '../shared/index.ts';

const props = defineProps<ConfigViewOf<typeof embedderSystem>>();

const config = computed((): EmbedderConfigValue => props.config ?? EMPTY_CONFIG);
// nothing saved yet: its usual place is a whole config already, so it can be saved as it stands
const firstRun = props.config === undefined;
if (firstRun) { props.change(EMPTY_CONFIG); }

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => embedderProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── where the service is ──
const where = computed({
  get: () => whereOf(config.value),
  set: (next: string) => { props.change(next === 'default' ? {} : { ...config.value, url: config.value.url ?? '' }); },
});
const url = computed({ get: () => config.value.url ?? '', set: (text: string) => { props.change({ ...config.value, url: text }); } });

// ── the check, answered by the embedder from its machine ──
const canCheck = computed(() => where.value === 'default' || (url.value.trim() !== '' && problemAt(own.value, 'url') === ''));
const check = async (): Promise<CheckOutcome> => serviceOutcome(await props.system.send.check_service({ url: where.value === 'default' ? null : url.value.trim() }).result);
const advancedOpen = ref(false);
</script>

<template>
  <ConfigPage :problems="own" testid="embedder-config">
    <ConfigStart
      v-if="firstRun" title="Start here: say where the embedding service runs"
      body="Search by meaning (finding files, chats and notes by what they are about) turns text into numbers on a small local model, EmbeddingGemma. It runs as its own service; fnloom only needs to know where."
      :steps="['Start the embedder service on a machine (a graphics card makes it fast; a processor works too).', 'Leave it at its usual place when it runs on the same machine, or type its address.', 'Check it, then Save.']"
    />

    <ConfigSection title="Service" about="Where the EmbeddingGemma service answers." icon="server" testid="embedder-service">
      <ConfigChoice v-model="where" label="Where it runs" :options="WHERE_OPTIONS" look="cards" testid="embedder-where" />
      <ConfigText
        v-if="where === 'address'" v-model="url" label="Address" type="url" mono :placeholder="USUAL_URL" required
        help="Its address and port, as the service prints when it starts." :problem="at('url')" testid="embedder-url"
      />
      <ConfigCheck
        :run="check" label="Check the service" about="Asks it which model it runs, and where." :disabled="!canCheck"
        wait-for="Type its address first." testid="embedder-check"
      />
    </ConfigSection>

    <ConfigSection title="What it does" about="Nothing to set here: this is what the embedder gives fnloom." icon="sparkles" testid="embedder-about">
      <div>
        <ul class="facts">
          <li><strong>Search by meaning</strong> for files, chats, notes and pictures’ descriptions: a search finds what is about the same thing, not only the same words.</li>
          <li><strong>Two models, one space</strong>: one for what is stored, one for what is searched for, both EmbeddingGemma (768 numbers per text).</li>
          <li><strong>Free and private</strong>: it runs on your own machine; nothing is sent to an outside service.</li>
        </ul>
      </div>
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How the embedder talks to the service: set on the machine it runs on." testid="embedder-advanced">
      <p class="note">These are environment settings of the embedder’s machine, not saved here. Most people never change them.</p>
      <dl class="env">
        <div><dt>FNLOOM_EMBEDDER_URL</dt><dd>Its usual place (default {{ USUAL_URL }}).</dd></div>
        <div><dt>EMBEDDER_BATCH</dt><dd>The most texts sent at once (default 64; the service may take fewer).</dd></div>
        <div><dt>EMBEDDER_TIMEOUT</dt><dd>How long one request may take (default 60 seconds).</dd></div>
        <div><dt>EMBEDDER_RETRIES</dt><dd>Tries while the service is busy or loading (default 4).</dd></div>
        <div><dt>EMBEDDER_QUERY_CACHE</dt><dd>Searches remembered, so repeats are instant (default 1000; 0 turns it off).</dd></div>
      </dl>
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.facts { display: grid; gap: var(--space-2); margin: 0; padding-left: var(--space-5); color: var(--text-dim); font-size: var(--text-sm); }
.facts strong { color: var(--text); font-weight: var(--weight-medium); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.env { display: grid; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.env div { display: grid; gap: 2px; min-width: 0; }
.env dt { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.env dd { margin: 0; color: var(--text-dim); }
</style>
