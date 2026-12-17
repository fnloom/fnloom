<script setup lang="ts">
/**
 * The install dialog's Marketplace choice: the marketplace searched as you type (the same store and listings as Browse
 * systems), each listing a compact `MarketplaceListingCard` with what it offers here: Install (the shared review →
 * install flow, `useMarketplaceInstall`), a disabled Installed · vX, Update (vX → vY), a disabled Install
 * downgrade, a paid system's lock with why, the command line for one nobody packaged, or, on a hub that runs on a
 * server, the command that runs a system that works with the computer it runs on on your own computer. After an
 * install it opens the system's page; `leave` asks the dialog to close. It shows the systems not installed here first
 * (`ListingFilter`), with Updates (its count on the corner), Installed and All a press away.
 */
import { SystemName } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiEmpty, UiInput, UiSegmented, UiSpinner } from '../../ui/index.ts';
import MarketplaceListingCard from './MarketplaceListingCard.vue';
import MarketplaceReviewDialog from './MarketplaceReviewDialog.vue';
import { useMarketplaceInstall } from '../state/marketplace-install.ts';
import { emptyFilterText, filterCounts, hasLicense, LISTING_FILTERS, showsUnder, sourceLabel, type ListingFilter } from '../state/marketplace.ts';

const emit = defineEmits<{ leave: [] }>();
const { marketplace: market, license } = useStores();
const router = useRouter();
const typed = ref('');
const words = ref('');
let timer: ReturnType<typeof setTimeout> | undefined;

watch(typed, (value) => {
  if (timer !== undefined) { clearTimeout(timer); }
  timer = setTimeout(() => { words.value = value.trim(); }, 300);
});
watch(words, (value) => { void market.search(value); });
onMounted(() => { void market.search(''); void license.load(); });
onBeforeUnmount(() => { if (timer !== undefined) { clearTimeout(timer); } });

const licensed = computed(() => hasLicense(license.view.value));
const found = computed(() => market.view.value?.listings ?? []);
const filter = ref<ListingFilter>('new');
const counts = computed(() => filterCounts(found.value));
/** The filter buttons: Updates carries how many are waiting on its corner. */
const filters = computed(() => LISTING_FILTERS.map((one) => (one.value === 'updates' ? { ...one, count: counts.value.updates } : one)));
const listings = computed(() => found.value.filter((listing) => showsUnder(listing, filter.value)));
const emptyFilter = computed(() => emptyFilterText(filter.value));
const problems = computed(() => market.view.value?.problems ?? []);
const showSource = computed(() => (market.view.value?.sources.length ?? 0) > 1);
const searching = computed(() => market.searching.busy.value && market.view.value === undefined);

const { reviewing, reviewOpen, start, confirm } = useMarketplaceInstall({
  words: () => words.value,
  installed: async (listing) => {
    emit('leave');
    await router.push(links.system(SystemName.parse(listing.name)));
  },
});
</script>

<template>
  <div class="picker" data-testid="install-marketplace">
    <UiInput v-model="typed" type="search" label="Search the marketplace" name="q" data-testid="install-marketplace-search" />
    <UiSegmented v-model="filter" :options="filters" label="Show" class="filters" data-testid="install-marketplace-filter" />
    <UiBanner v-for="problem in problems" :key="problem.source" tone="warn" data-testid="marketplace-problem">
      Couldn't reach {{ sourceLabel(problem.source) }}: {{ problem.problem }}
    </UiBanner>
    <UiBanner v-if="market.searching.problem.value !== ''" tone="danger">{{ market.searching.problem.value }}</UiBanner>
    <div v-if="searching" class="loading"><UiSpinner /></div>
    <UiEmpty
      v-else-if="market.view.value !== undefined && found.length === 0" icon="search" title="No systems found"
      :body="words === '' ? 'Nothing is listed yet.' : 'Try other words.'"
    />
    <UiEmpty v-else-if="market.view.value !== undefined && listings.length === 0" icon="check" :title="emptyFilter.title" :body="emptyFilter.body" data-testid="install-filter-empty" />
    <ul v-else class="listings" data-testid="install-listings">
      <li v-for="listing in listings" :key="`${listing.source}/${listing.name}`">
        <MarketplaceListingCard
          :listing="listing" :licensed="licensed" :hub-url="market.view.value?.hub?.url" :show-source="showSource" compact
          @install="start(listing)" @leave="emit('leave')"
        />
      </li>
    </ul>
    <MarketplaceReviewDialog v-model:open="reviewOpen" :review="reviewing?.review" :listing="reviewing?.listing" @confirm="confirm" />
  </div>
</template>

<style scoped>
.picker { display: grid; gap: var(--space-3); min-width: 0; }
.listings { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); max-height: min(52vh, 480px); margin: 0; padding: 0; overflow: auto; list-style: none; }
.listings > li { min-width: 0; }
.filters { margin-top: 4px; }
.loading { display: grid; place-items: center; padding: var(--space-5); }
</style>
