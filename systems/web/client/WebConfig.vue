<script setup lang="ts">
/**
 * web's config page, drawn with the SDK's config kit: the Tavily key search needs (sealed once saved; left empty, the
 * machine's TAVILY_API_KEY is used) with a test search, how pages are read (when they run in the headless browser, and
 * whether your own network may be reached), the browser itself with a check that it starts, and under Advanced the
 * size and time limits of one page. Every field left out takes the machine's setting, which the page reads with the
 * `machine` action and shows as the default.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigField, ConfigNumber, ConfigPage, ConfigSecret, ConfigSection, ConfigStart, ConfigToggle } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, onMounted, ref, watch } from 'vue';
import type { web } from '../shared/index.ts';
import {
  browserOutcome, EMPTY_CONFIG, MACHINE_DEFAULTS, renderOptions, searchOutcome, TAVILY_KEYS, webProblems, withField, type RenderChoice, type WebConfig, type WebMachineValue,
} from './config.ts';

const props = defineProps<ConfigViewOf<typeof web>>();
const { Badge, Icon } = useConfigParts();

const config = computed((): WebConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function field<K extends keyof WebConfig>(key: K, value: WebConfig[K] | undefined): void {
  props.change(withField(config.value, key, value));
}

// ── problems: ours in words; a field shows the type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => webProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the machine's settings, the defaults of every field ──
const machine = ref<WebMachineValue>(MACHINE_DEFAULTS);
const machineRead = ref<boolean | undefined>();
onMounted(async () => {
  try { machine.value = await props.system.send.machine({}).result; machineRead.value = true; } catch { machineRead.value = false; }
});

// ── search ──
const keyState = computed(() => {
  if ((config.value.tavilyKey ?? '') !== '') { return { tone: 'ok' as const, word: 'Its own key' }; }
  return machine.value.searchKey ? { tone: 'ok' as const, word: 'The machine’s key' } : { tone: 'warn' as const, word: 'No key yet' };
});
const testSearch = async (): Promise<CheckOutcome> => searchOutcome(await props.system.send.test_search({ key: config.value.tavilyKey ?? null }).result);

// ── reading pages ──
const render = computed({
  get: (): RenderChoice => config.value.render ?? 'machine',
  set: (next: string) => { field('render', next === 'auto' || next === 'always' || next === 'never' ? next : undefined); },
});
const allowPrivate = computed({ get: () => config.value.allowPrivate ?? machine.value.allowPrivate, set: (on: boolean) => { field('allowPrivate', on); } });

// ── the browser ──
const checkBrowser = async (): Promise<CheckOutcome> => browserOutcome(await props.system.send.check_browser({}).result);

const advancedOpen = ref(config.value.maxBytes !== undefined || config.value.timeout !== undefined);
</script>

<template>
  <ConfigPage :problems="own" :recommend="keyState.tone === 'warn' ? 'search needs a key' : ''" testid="web-config">
    <ConfigStart
      v-if="first" icon="globe" :title="machine.searchKey ? 'Start here: web works as it is' : 'Start here: add a search key'"
      :body="machine.searchKey ? 'The machine web runs on already has a Tavily key, so the chat can search and read pages. Save to switch it on, or change how pages are read below.' : 'Reading pages works with no setup. Searching the web needs a Tavily API key (Tavily has a free plan).'"
      :steps="machine.searchKey ? [] : ['Make a key at tavily.com (API keys), and paste it under Search.', 'Press Test a search to see it work.', 'Save.']"
    />

    <ConfigSection title="Search" about="The chat finds pages through Tavily, a search API made for AI." icon="search" testid="web-search">
      <template #status><component :is="Badge" :tone="keyState.tone" dot data-testid="web-key-state">{{ keyState.word }}</component></template>
      <ConfigSecret
        :model-value="config.tavilyKey" label="Tavily API key"
        :help="machine.searchKey ? 'Optional: the machine web runs on has one (TAVILY_API_KEY). A key here is used instead.' : 'Starts with tvly-. Sealed once saved, and never shown again.'"
        :required="!machine.searchKey" placeholder="tvly-…" :problem="at('tavilyKey')" testid="web-tavily-key" @update:model-value="field('tavilyKey', $event)"
      />
      <ConfigCheck :run="testSearch" label="Test a search" success="Works" about="Searches once for “fnloom”: uses one Tavily credit." testid="web-test-search" />
      <a class="link" :href="TAVILY_KEYS" target="_blank" rel="noopener" data-testid="web-tavily-link"><component :is="Icon" name="key" :size="14" />Get a key at tavily.com<component :is="Icon" name="external" :size="12" /></a>
    </ConfigSection>

    <ConfigSection title="Reading pages" about="How web fetches the pages the chat reads. Every page is kept as a hub resource." icon="globe" testid="web-reading">
      <ConfigChoice v-model="render" label="Run pages in the browser" :options="renderOptions(machine)" look="cards" :problem="at('render')" testid="web-render" />
      <ConfigToggle
        v-model="allowPrivate" label="Reach your own network" testid="web-allow-private"
        :help="allowPrivate ? 'On: pages on this network (a router, a NAS, localhost) can be read. Anyone who can chat can reach them through web.' : 'Off: only the public internet. Addresses on your own network (192.168.…, localhost) are refused.'"
      />
    </ConfigSection>

    <ConfigSection title="The browser" about="Pages built by scripts, and page pictures, run in a headless Chrome on the machine web runs on." icon="monitor" testid="web-browser">
      <ConfigField label="Chrome it uses" help="Set where web runs (WEB_CHROME), so read only here." testid="web-chrome">
        <code v-if="machine.chrome !== null" class="chrome">{{ machine.chrome }}</code>
        <span v-else>The one puppeteer installed</span>
      </ConfigField>
      <ConfigCheck :run="checkBrowser" label="Check the browser" success="Works" failure="Not working" about="Starts it and draws a tiny page; nothing is fetched." testid="web-check-browser" />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How big a page may be, and how long one may take. Blank: the machine’s settings." testid="web-advanced">
      <ConfigNumber
        :model-value="config.maxBytes" label="Largest page" help="Bigger pages and files are refused rather than cut off." kind="size" :fallback="machine.maxBytes" :min="1024"
        :problem="at('maxBytes')" testid="web-max-bytes" @update:model-value="field('maxBytes', $event)"
      />
      <ConfigNumber
        :model-value="config.timeout" label="One page may take" help="To fetch, headers and body; a slower page fails." kind="duration" :fallback="machine.timeout" :min="1000"
        :problem="at('timeout')" testid="web-timeout" @update:model-value="field('timeout', $event)"
      />
    </ConfigAdvanced>
    <p v-if="machineRead === false" class="note" data-testid="web-machine-unread">web isn’t connected, so the machine’s own settings can’t be read now: the defaults shown are web’s usual ones.</p>
  </ConfigPage>
</template>

<style scoped>
.link { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.link:hover { text-decoration: underline; }
.chrome { font-family: var(--mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
.note { margin: 0; padding: 0 var(--space-1); color: var(--text-dim); font-size: var(--text-sm); }
</style>
