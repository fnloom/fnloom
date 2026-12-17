<script setup lang="ts">
/**
 * Browse systems: the listings of every marketplace source this hub has on (the public marketplace, and a company's
 * own or the license package's systems when an extension adds them), searched as you type (the words in the URL).
 * Each listing is a `MarketplaceListingCard`, installed through the shared review → install flow
 * (`useMarketplaceInstall`, `MarketplaceReviewDialog`): Install checks the package and shows its review (what it is and
 * where it came from, its contract, what it asks for, the scan of its code, a paired instance it would replace) for the
 * admin to confirm before the hub installs exactly that package; a paid system shows what it comes with; one nobody
 * packaged shows the command that installs it; on a hub that runs on a server, one that works with the computer it
 * runs on shows the command that runs it on your own computer. The install dialog's Marketplace choice shows the same.
 * It shows the systems not installed here first (`ListingFilter`, `show` in the URL), with Updates (its count on the
 * corner), Installed and All a press away.
 */
import { SystemName } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { ROUTES, links } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiEmpty, UiInput, UiSegmented } from '../../ui/index.ts';
import MarketplaceListingCard from '../components/MarketplaceListingCard.vue';
import MarketplaceReviewDialog from '../components/MarketplaceReviewDialog.vue';
import { useMarketplaceInstall } from '../state/marketplace-install.ts';
import { emptyFilterText, filterCounts, hasLicense, LISTING_FILTERS, ListingFilter, showsUnder, sourceLabel } from '../state/marketplace.ts';

const { marketplace: market, license } = useStores();
const router = useRouter();
const query = useRouteQuery(ROUTES.marketplace);
const words = query.text('q');
const typed = ref(words.value);
let timer: ReturnType<typeof setTimeout> | undefined;

watch(typed, (value) => {
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => { words.value = value.trim(); }, 300);
});
watch(words, (value) => { void market.search(value); });
onMounted(() => { void market.search(words.value); void license.load(); });
// a hub without Settings › License (or where it can't be read) counts as having no license
const licensed = computed(() => hasLicense(license.view.value));

const found = computed(() => market.view.value?.listings ?? []);
const filter = query.choice('show', ListingFilter, 'new');
const counts = computed(() => filterCounts(found.value));
/** The filter buttons: Updates carries how many are waiting on its corner. */
const filters = computed(() => LISTING_FILTERS.map((one) => (one.value === 'updates' ? { ...one, count: counts.value.updates } : one)));
const listings = computed(() => found.value.filter((listing) => showsUnder(listing, filter.value)));
const emptyFilter = computed(() => emptyFilterText(filter.value));
const problems = computed(() => market.view.value?.problems ?? []);
const showSource = computed(() => (market.view.value?.sources.length ?? 0) > 1);

const { reviewing, reviewOpen, start, confirm } = useMarketplaceInstall({
  words: () => words.value,
  installed: async (listing) => { await router.push(links.system(SystemName.parse(listing.name))); },
});
</script>

<template>
  <AppPage title="Browse systems" guide="systems" description="Systems you can add to your hub. Every package is checked against the marketplace's signature before it installs.">
    <template #actions>
      <UiButton icon="server" @click="router.push(links.systems())">Your systems</UiButton>
    </template>

    <UiInput v-model="typed" type="search" label="Search systems" name="q" data-testid="marketplace-search" />
    <UiSegmented v-model="filter" :options="filters" label="Show" class="filters" data-testid="marketplace-filter" />

    <UiBanner v-for="problem in problems" :key="problem.source" tone="warn" data-testid="marketplace-problem">
      Couldn't reach {{ sourceLabel(problem.source) }}: {{ problem.problem }}
    </UiBanner>

    <UiEmpty v-if="market.view.value !== undefined && found.length === 0" icon="search" title="No systems found" :body="words === '' ? 'Nothing is listed yet.' : 'Try other words.'" />
    <UiEmpty v-else-if="market.view.value !== undefined && listings.length === 0" icon="check" :title="emptyFilter.title" :body="emptyFilter.body" data-testid="marketplace-filter-empty" />

    <ul class="listings" data-testid="listings">
      <li v-for="listing in listings" :key="`${listing.source}/${listing.name}`">
        <MarketplaceListingCard :listing="listing" :licensed="licensed" :hub-url="market.view.value?.hub?.url" :show-source="showSource" @install="start(listing)" />
      </li>
    </ul>

    <MarketplaceReviewDialog v-model:open="reviewOpen" :review="reviewing?.review" :listing="reviewing?.listing" @confirm="confirm" />
  </AppPage>
</template>

<style scoped>
.filters { margin-top: 4px; }
.listings { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.listings > li { display: grid; min-width: 0; }
</style>
