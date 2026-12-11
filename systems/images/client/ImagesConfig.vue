<script setup lang="ts">
/**
 * The images config page, drawn with the SDK's config kit: when a picture call asks the person before spending (the
 * usual limit, a limit of the admin's, or always), the hub's image models priced beside it (which would ask first,
 * and how each takes an edit's painted area), where models and keys are set up, and under Advanced the machine's
 * picture limits. The page saves; this only hands the draft back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigCheck, ConfigChoice, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import type { images, ModelPricesValue } from '../shared/index.ts';
import { asksFirst, EMPTY_CONFIG, imagesProblems, limitOf, maskWords, money, MOST_ASK_OVER, pricesOutcome, SPEND_OPTIONS, spendChoice, type ImagesConfigValue } from './config.ts';

const props = defineProps<ConfigViewOf<typeof images>>();
const { Badge } = useConfigParts();

const config = computed((): ImagesConfigValue => props.config ?? EMPTY_CONFIG);
// nothing saved yet: the usual limit is a whole config already, so it can be saved as it stands
const firstRun = props.config === undefined;
if (firstRun) { props.change(EMPTY_CONFIG); }

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => imagesProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── spending ──
const choice = computed({
  get: () => spendChoice(config.value),
  set: (next: string) => {
    if (next === 'usual') { props.change({}); }
    if (next === 'always') { props.change({ ...config.value, askOver: 0 }); }
    if (next === 'over') { props.change({ ...config.value, askOver: config.value.askOver === undefined || config.value.askOver === 0 ? 0.5 : config.value.askOver }); }
  },
});
const limit = computed({ get: () => config.value.askOver, set: (dollars: number | undefined) => { props.change({ ...config.value, askOver: dollars ?? 0.5 }); } });

// ── the models, priced by the system through the hub ──
const prices = ref<ModelPricesValue | undefined>(undefined);
async function price(): Promise<CheckOutcome> {
  prices.value = await props.system.send.price_models({}).result;
  return pricesOutcome(prices.value);
}
const advancedOpen = ref(false);
</script>

<template>
  <ConfigPage :problems="own" testid="images-config">
    <ConfigStart
      v-if="firstRun" title="Start here: say when pictures ask before spending"
      body="Making or editing a picture calls an image model, which costs money. Each call works out its price first; you choose when the person is asked before it spends."
      :steps="['Keep the usual limit, or choose your own.', 'Price the image models to see what a picture costs.', 'Save.']"
    />

    <ConfigSection title="Spending" about="When a picture waits for the person to say yes before an image model is paid." icon="coins" testid="images-spending">
      <ConfigChoice v-model="choice" label="Ask before making a picture" :options="SPEND_OPTIONS" look="cards" testid="images-spend" />
      <ConfigNumber
        v-if="choice === 'over'" v-model="limit" label="Ask when a picture costs more than" help="In dollars, for one call (several pictures at once add up)." suffix="dollars"
        :whole="false" :min="0.01" :max="MOST_ASK_OVER" :problem="at('askOver')" testid="images-ask-over"
      />
      <p class="note">Editing, local changes (crop, resize, rotate, convert) and keeping pictures never cost anything and never ask.</p>
    </ConfigSection>

    <ConfigSection title="Image models" about="The models that make pictures, and what one picture costs on each." icon="image" testid="images-models">
      <ConfigCheck :run="price" label="Price the image models" about="Asks the hub what each would charge. No picture is made." testid="images-price" />
      <ul v-if="prices !== undefined && prices.items.length > 0" class="models" data-testid="images-model-list">
        <li v-for="item in prices.items" :key="item.id" class="model">
          <span class="words">
            <span class="name">{{ item.name }}<component :is="Badge" v-if="item.role" tone="accent">Usual</component></span>
            <span class="dim">{{ item.problem ?? [item.provider, maskWords(item.mask)].filter((part) => part !== undefined && part !== '').join(' · ') }}</span>
          </span>
          <span v-if="item.cost !== undefined" class="price">
            <strong>{{ money(item.cost) }}</strong>
            <component :is="Badge" :tone="asksFirst(item.cost, limitOf(config)) ? 'warn' : 'ok'" dot>{{ asksFirst(item.cost, limitOf(config)) ? 'Asks first' : 'Goes ahead' }}</component>
          </span>
        </li>
      </ul>
      <p class="note">Image models and their keys are added under <strong>Admin › Models</strong>; the <strong>image</strong> role there picks the usual one. A person may still name another model they can use.</p>
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How big a picture may be: set on the machine the images system runs on." testid="images-advanced">
      <p class="note">These are environment settings of the images system’s machine, not saved here. Most people never change them.</p>
      <dl class="env">
        <div><dt>IMAGES_MAX_INPUT</dt><dd>The largest picture sent to a model (default 20 MB); bigger ones are shrunk first.</dd></div>
        <div><dt>IMAGES_MAX_FILE</dt><dd>The largest picture read or kept (default 60 MB).</dd></div>
        <div><dt>IMAGES_MAX_SIDE</dt><dd>The most pixels on a picture’s longer side after a change (default 12,000).</dd></div>
      </dl>
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.note strong { color: var(--text); font-weight: var(--weight-medium); }
.models { display: grid; gap: var(--space-2); margin: 0; padding: var(--space-3) var(--space-4); list-style: none; }
.model { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.words { display: grid; gap: 2px; min-width: 0; }
.name { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-weight: var(--weight-medium); }
.price { display: inline-flex; align-items: center; gap: var(--space-2); }
.dim { color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.env { display: grid; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.env div { display: grid; gap: 2px; min-width: 0; }
.env dt { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.env dd { margin: 0; color: var(--text-dim); }
</style>
