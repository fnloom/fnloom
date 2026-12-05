<script setup lang="ts">
/**
 * Browse systems: the listings of every marketplace source this hub has on (the public marketplace, and a company's
 * own or the license package's systems when an extension adds them), searched as you type (the words in the URL).
 * Install checks the package and shows its review (what it is and where it came from, its contract, what it asks for,
 * the scan of its code, a paired instance it would replace) for the admin to confirm before the hub installs exactly
 * that package; a paid system shows what it comes with; one nobody packaged shows the command that installs it.
 */
import { SystemName, type MarketplaceListingView, type MarketplaceReview } from '@fnloom/core';
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import ApprovalPreview from '../../components/approvals/ApprovalPreview.vue';
import { ROUTES, links } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCodeBlock, UiDialog, UiEmpty, UiInput } from '../../ui/index.ts';
import { commandLineOf, editionUrl, hasLicense, listingAction, listingVersion, lockedNote } from '../state/marketplace.ts';

const { marketplace: market, license, toasts } = useStores();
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

const listings = computed(() => market.view.value?.listings ?? []);
const problems = computed(() => market.view.value?.problems ?? []);
const showSource = computed(() => (market.view.value?.sources.length ?? 0) > 1);

function sourceLabel(source: string): string {
  if (source === 'public') return 'Public marketplace';
  if (source === 'company') return 'Your company';
  if (source === 'licensed') return 'License package';
  return source;
}

/** The listing whose review is open, and the review. */
const reviewing = shallowRef<{ readonly listing: MarketplaceListingView; readonly review: MarketplaceReview } | undefined>(undefined);
const reviewOpen = computed({ get: () => reviewing.value !== undefined, set: (open: boolean) => { if (!open) reviewing.value = undefined; } });

/** A paid system an extension package carries installs at once (it comes with the license); a package shows its review first. */
async function start(listing: MarketplaceListingView): Promise<void> {
  if (listing.install.type === 'license') { await install(listing); return; }
  const review = await market.review(listing);
  if (!review.ok) { toasts.error(review.problem); return; }
  reviewing.value = { listing, review: review.value };
}

async function confirm(): Promise<void> {
  const open = reviewing.value;
  if (open === undefined) return;
  reviewing.value = undefined;
  await install(open.listing, open.review);
}

async function install(listing: MarketplaceListingView, review?: MarketplaceReview): Promise<void> {
  const result = await market.install(listing, words.value, review);
  if (!result.ok) { toasts.error(result.problem); return; }
  toasts.ok(`Installed ${listing.title ?? listing.name} ${result.value.version}`.trim(), 'It pairs and starts by itself; review what it adds on its page before anyone can use it.');
  await router.push(links.system(SystemName.parse(listing.name)));
}
</script>

<template>
  <AppPage title="Browse systems" description="Systems you can add to your hub. Every package is checked against the marketplace's signature before it installs.">
    <template #actions>
      <UiButton icon="server" @click="router.push(links.systems())">Your systems</UiButton>
    </template>

    <UiInput v-model="typed" type="search" label="Search systems" name="q" data-testid="marketplace-search" />

    <UiBanner v-for="problem in problems" :key="problem.source" tone="warn" data-testid="marketplace-problem">
      Couldn't reach {{ sourceLabel(problem.source) }}: {{ problem.problem }}
    </UiBanner>

    <UiEmpty v-if="market.view.value !== undefined && listings.length === 0" icon="search" title="No systems found" :body="words === '' ? 'Nothing is listed yet.' : 'Try other words.'" />

    <ul class="listings" data-testid="listings">
      <li v-for="listing in listings" :key="`${listing.source}/${listing.name}`" class="listing" :data-testid="`listing-${listing.name}`">
        <div class="head">
          <div class="titles">
            <h3 class="title">{{ listing.title ?? listing.name }}</h3>
            <p class="meta">
              <span v-if="listing.title !== undefined" class="name">{{ listing.name }}</span>
              <span v-if="listingVersion(listing) !== undefined">{{ listingVersion(listing) }}</span>
              <span v-if="listing.publisher !== undefined">by {{ listing.publisher }}</span>
              <span v-if="listing.downloads > 0">{{ listing.downloads }} installs</span>
              <span v-if="showSource">{{ sourceLabel(listing.source) }}</span>
            </p>
          </div>
          <div class="badges">
            <UiBadge v-if="listing.verifiedPublisher" tone="ok">Verified publisher</UiBadge>
            <UiBadge v-if="listing.reviewed" tone="accent">Reviewed</UiBadge>
            <UiBadge v-if="listing.edition !== undefined" tone="accent">{{ listing.edition === 'enterprise' ? 'Enterprise' : 'Pro' }}</UiBadge>
          </div>
        </div>
        <p class="description">{{ listing.description }}</p>
        <div class="actions">
          <template v-if="listingAction(listing) === 'locked'">
            <span class="locked" data-testid="locked-note">{{ lockedNote(listing, licensed).text }}</span>
            <UiButton v-if="lockedNote(listing, licensed).action === 'enter-license'" icon="key" @click="router.push(links.settings('license'))">Enter a license</UiButton>
            <a v-else class="edition" :href="editionUrl(listing)" target="_blank" rel="noopener noreferrer" data-testid="edition-link">{{ listing.edition === 'enterprise' ? 'About Enterprise' : 'About Pro' }}</a>
          </template>
          <template v-else-if="listingAction(listing) === 'command-line'">
            <span class="hint">Not packaged for the marketplace yet. Install it from the command line:</span>
            <UiCodeBlock :code="commandLineOf(listing) ?? ''" />
          </template>
          <template v-else-if="listingAction(listing) === 'installed'">
            <UiBadge tone="ok" dot>Installed {{ listing.installed }}</UiBadge>
          </template>
          <UiButton
            v-else variant="primary" :icon="listingAction(listing) === 'update' ? 'refresh' : 'download'"
            :loading="market.busy.value === `${listing.source}/${listing.name}`" :disabled="market.busy.value !== ''"
            :data-testid="`install-${listing.name}`" @click="start(listing)"
          >
            {{ listingAction(listing) === 'update' ? `Update to ${listingVersion(listing) ?? 'the newest'}` : 'Install' }}
          </UiButton>
          <a v-if="listing.homepage !== undefined" class="homepage" :href="listing.homepage" target="_blank" rel="noopener noreferrer">About it</a>
        </div>
      </li>
    </ul>

    <UiDialog
      v-model:open="reviewOpen" :title="reviewing?.review.preview.title ?? ''" width="720px"
      description="Check what it is and what it can do before it installs. The hub installs exactly this package."
    >
      <div v-if="reviewing" data-testid="marketplace-review">
        <ApprovalPreview :preview="reviewing.review.preview" />
      </div>
      <template #footer>
        <UiButton data-testid="review-cancel" @click="reviewOpen = false">Cancel</UiButton>
        <UiButton variant="primary" :icon="reviewing?.review.replaces ? 'refresh' : 'download'" data-testid="review-install" @click="confirm">
          {{ reviewing?.review.replaces ? 'Replace and install' : 'Install' }}
        </UiButton>
      </template>
    </UiDialog>
  </AppPage>
</template>

<style scoped>
.listings { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.listing { display: grid; gap: var(--space-2); align-content: start; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.titles { min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 2px 0 0; color: var(--text-muted); font-size: var(--text-xs); }
.name { font-family: var(--font-mono); }
.badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
.description { margin: 0; color: var(--text); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.locked, .hint { color: var(--text-muted); font-size: var(--text-sm); }
.homepage { margin-left: auto; font-size: var(--text-sm); }
</style>
