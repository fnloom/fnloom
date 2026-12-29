<script setup lang="ts">
/**
 * The Systems step's actions (admins): the recommended systems from the marketplace, some ticked; **Check selected**
 * downloads and checks each one (its review: "See what it can do"), **Install checked** installs exactly what was
 * checked, and each shows where it is on its way in, live: downloading and checking, installing, connecting, going live,
 * waiting for its config, live. fnloom's own systems (`firstPartyListing`) go live right here as soon as they connect,
 * their config pages ready; anyone else's waits for the admin's review on its page. Below, every system this hub has,
 * with what it waits for and a link to it.
 */
import { firstPartyListing, type GuideSystem, type MarketplaceListingView, type MarketplaceReview } from '@fnloom/core';
import { computed, onMounted, ref, shallowRef } from 'vue';
import { useLive } from '../../app/live.ts';
import { links } from '../../app/routes.ts';
import MarketplaceReviewDialog from '../../admin/components/MarketplaceReviewDialog.vue';
import { lockedText } from '../../admin/state/marketplace.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton } from '../../ui/index.ts';
import { systemWaits } from '../logic/steps.ts';
import { installable, installStage, readyToGoLive, recommendedListings, STAGE_WORDS, stageShare, type InstallPhase, type InstallStage } from '../logic/systems.ts';

const { marketplace: market, guide } = useStores();

/** What this page did with each listing, by name. */
interface Doing { readonly phase: InstallPhase; readonly review?: MarketplaceReview; readonly problem?: string }
const doing = shallowRef<ReadonlyMap<string, Doing>>(new Map());
const ticked = ref<Set<string>>(new Set());
const reviewing = shallowRef<{ listing: MarketplaceListingView; review: MarketplaceReview } | undefined>(undefined);
const reviewOpen = computed({ get: () => reviewing.value !== undefined, set: (open: boolean) => { if (!open) { reviewing.value = undefined; } } });

const listings = computed(() => recommendedListings(market.view.value?.listings ?? []));
const installed = computed(() => guide.facts.value.value?.systems.installed ?? []);
const systemOf = (name: string): GuideSystem | undefined => installed.value.find((system) => system.name === name);

function set(name: string, next: Doing): void {
  doing.value = new Map([...doing.value, [name, next]]);
}

onMounted(async () => {
  await market.search('');
  ticked.value = new Set(listings.value.filter(({ pick, listing }) => pick.ticked && installable(listing)).map(({ listing }) => listing.name));
});

/** A recommended listing's stage, if it is on its way in or there. */
function stageOf(listing: MarketplaceListingView): InstallStage | undefined {
  const system = systemOf(listing.name);
  const phase = doing.value.get(listing.name)?.phase;
  if (phase === undefined && system === undefined) { return undefined; }
  return installStage(phase, system, firstPartyListing(listing));
}

const toCheck = computed(() => listings.value.filter(({ listing }) => ticked.value.has(listing.name) && installable(listing) && doing.value.get(listing.name) === undefined));
const checked = computed(() => listings.value.filter(({ listing }) => doing.value.get(listing.name)?.phase === 'checked'));
const busy = computed(() => [...doing.value.values()].some((one) => one.phase === 'checking' || one.phase === 'installing'));

/** Download and check each ticked listing, one at a time. */
async function checkSelected(): Promise<void> {
  for (const { listing } of toCheck.value) {
    set(listing.name, { phase: 'checking' });
    const review = await market.review(listing);
    set(listing.name, review.ok ? { phase: 'checked', review: review.value } : { phase: 'failed', problem: review.problem });
  }
}

/** The systems this page is putting live now, by name. */
const goingLive = new Set<string>();

/** Put each of fnloom's own systems installed here live once it has connected (one at a time each). */
async function goLiveReady(): Promise<void> {
  for (const { listing } of listings.value) {
    const name = listing.name;
    if (goingLive.has(name) || !readyToGoLive(doing.value.get(name)?.phase, systemOf(name), firstPartyListing(listing))) { continue; }
    goingLive.add(name);
    try {
      const outcome = await market.goLive(listing.name);
      if (outcome.ok && outcome.value !== 'waiting') { await guide.load(true); }
    } finally {
      goingLive.delete(name);
    }
  }
}

/** Whether a system installed here is still on its way: connecting, or one of fnloom's own not live yet. */
function moving(): boolean {
  return listings.value.some(({ listing }) => {
    const one = doing.value.get(listing.name);
    const stage = one?.phase === 'installed' ? installStage(one.phase, systemOf(listing.name), firstPartyListing(listing)) : undefined;
    return stage === 'connecting' || stage === 'going-live';
  });
}

/** fnloom's own systems still not live when the page stops following: left for the admin's review, with why. */
function holdLeft(): void {
  const why = market.goingLive.problem.value;
  for (const { listing } of listings.value) {
    if (readyToGoLive(doing.value.get(listing.name)?.phase, systemOf(listing.name), firstPartyListing(listing))) {
      set(listing.name, { phase: 'held', problem: why === '' ? 'It didn’t go live by itself: review it on its page and press Go live.' : why });
    }
  }
}

/** Following the hub, until this time (ms). */
const following = ref(false);
let until = 0;
/**
 * Follow the hub until every system installed here is live or waits for the admin (about three minutes at most),
 * putting fnloom's own live as each connects.
 */
function followHub(): void {
  until = Date.now() + 180_000;
  following.value = true;
}
useLive(() => {
  void guide.load(true).then(goLiveReady).then(() => {
    if (!moving()) { following.value = false; } else if (Date.now() > until) { following.value = false; holdLeft(); }
  });
}, 3_000, () => following.value);

/** Install one checked listing as it was checked. */
async function installOne(listing: MarketplaceListingView, review: MarketplaceReview | undefined): Promise<void> {
  set(listing.name, { phase: 'installing', ...(review === undefined ? {} : { review }) });
  const result = await market.install(listing, '', review);
  set(listing.name, result.ok ? { phase: 'installed' } : { phase: 'failed', problem: result.problem });
}

/** Install every checked listing, then follow them in. */
async function installChecked(): Promise<void> {
  for (const { listing } of checked.value) { await installOne(listing, doing.value.get(listing.name)?.review); }
  await guide.load(true);
  await goLiveReady();
  followHub();
}

/** Open a checked listing's review. */
function openReview(listing: MarketplaceListingView): void {
  const review = doing.value.get(listing.name)?.review;
  if (review !== undefined) { reviewing.value = { listing, review }; }
}

/** Install the listing whose review is open. */
async function confirmOne(): Promise<void> {
  const open = reviewing.value;
  reviewing.value = undefined;
  if (open === undefined) { return; }
  await installOne(open.listing, open.review);
  await guide.load(true);
  await goLiveReady();
  followHub();
}

/** A tick box changed. */
function onTick(name: string, event: Event): void {
  if (event.target instanceof HTMLInputElement) { toggle(name, event.target.checked); }
}

function toggle(name: string, on: boolean): void {
  const next = new Set(ticked.value);
  if (on) { next.add(name); } else { next.delete(name); }
  ticked.value = next;
}

/** What an installed system waits for, in words. */
const WAITS = { config: 'Needs its config', review: 'Waiting for your review', connect: 'Waiting to connect' } as const;
</script>

<template>
  <div class="systems" data-testid="guide-systems">
    <h3 class="sub">Recommended from the marketplace</h3>
    <UiBanner v-if="market.searching.problem.value" tone="danger">{{ market.searching.problem.value }}</UiBanner>
    <p v-else-if="market.view.value && listings.length === 0" class="dim">The marketplace doesn’t list the recommended systems here. Browse every system from Systems › Browse systems.</p>
    <ul class="list">
      <li v-for="{ pick, listing } in listings" :key="listing.name" class="row" data-testid="guide-system" :data-system="listing.name" :data-stage="stageOf(listing) ?? ''">
        <label class="pick">
          <input
            type="checkbox" :checked="ticked.has(listing.name)" :disabled="!installable(listing) || doing.has(listing.name) || busy"
            :aria-label="`Add ${listing.title ?? listing.name}`" data-testid="guide-system-tick" @change="onTick(listing.name, $event)"
          >
          <span class="name">{{ listing.title ?? listing.name }}</span>
        </label>
        <p class="why">{{ pick.why }}</p>
        <div class="state">
          <template v-if="stageOf(listing)">
            <UiBadge :tone="stageOf(listing) === 'live' ? 'ok' : stageOf(listing) === 'failed' ? 'danger' : stageOf(listing) === 'review' || stageOf(listing) === 'config' ? 'warn' : 'accent'" data-testid="guide-system-stage">
              {{ STAGE_WORDS[stageOf(listing) ?? 'checking'] }}
            </UiBadge>
            <span v-if="stageOf(listing) !== 'failed'" class="bar" role="progressbar" :aria-valuenow="Math.round(stageShare(stageOf(listing) ?? 'checking') * 100)" aria-valuemin="0" aria-valuemax="100" :aria-label="`${listing.title ?? listing.name} progress`">
              <span :style="{ width: `${stageShare(stageOf(listing) ?? 'checking') * 100}%` }" />
            </span>
          </template>
          <UiBadge v-else-if="listing.blocked === 'locked'" tone="accent">{{ lockedText(listing) }}</UiBadge>
          <UiBadge v-else-if="listing.blocked === 'machine'" tone="neutral">Runs on your own computer</UiBadge>
          <UiBadge v-else-if="listing.blocked === 'source-only'" tone="neutral">Install from the command line</UiBadge>
          <UiBadge v-else-if="listing.installed" tone="ok">Installed</UiBadge>
        </div>
        <p v-if="doing.get(listing.name)?.problem" class="problem">{{ doing.get(listing.name)?.problem }}</p>
        <div class="links">
          <UiButton v-if="doing.get(listing.name)?.phase === 'checked'" size="sm" variant="ghost" icon="eye" data-testid="guide-system-review" @click="openReview(listing)">See what it can do</UiButton>
          <RouterLink v-if="stageOf(listing) === 'review'" :to="links.review(listing.name)" class="link" data-testid="guide-system-review-link" @click="guide.returnTo.value = 'systems'">Review and Go live</RouterLink>
          <RouterLink v-if="stageOf(listing) === 'config' || stageOf(listing) === 'live'" :to="links.system(listing.name, 'config')" class="link" @click="guide.returnTo.value = 'systems'">Config page</RouterLink>
          <RouterLink :to="links.marketplaceListing(listing.source, listing.name)" class="link">Details</RouterLink>
        </div>
      </li>
    </ul>
    <div class="actions">
      <UiButton :disabled="toCheck.length === 0 || busy" :loading="busy && checked.length === 0" icon="download" data-testid="guide-systems-check" @click="checkSelected">
        Check selected{{ toCheck.length > 0 ? ` (${toCheck.length})` : '' }}
      </UiButton>
      <UiButton variant="primary" :disabled="checked.length === 0 || busy" icon="check" data-testid="guide-systems-install" @click="installChecked">
        Install checked{{ checked.length > 0 ? ` (${checked.length})` : '' }}
      </UiButton>
    </div>
    <p class="dim note" data-testid="guide-systems-note">Checking downloads each package and checks the marketplace’s signature; nothing installs until you press Install. fnloom’s own systems (published by fnloom, verified) go live here as soon as they connect, with their config pages ready. A system from anyone else waits for your review on its page before anyone can use it.</p>

    <h3 class="sub">On this hub</h3>
    <ul class="list compact" data-testid="guide-installed">
      <li v-for="system in installed" :key="system.name" class="row small">
        <RouterLink :to="links.system(system.name)" class="name link">{{ system.name }}</RouterLink>
        <UiBadge v-if="systemWaits(system)" tone="warn">{{ WAITS[systemWaits(system) ?? 'config'] }}</UiBadge>
        <UiBadge v-else-if="system.status === 'connected'" tone="ok">Live</UiBadge>
        <UiBadge v-else tone="neutral">Stopped</UiBadge>
      </li>
    </ul>
    <MarketplaceReviewDialog v-model:open="reviewOpen" :review="reviewing?.review" :listing="reviewing?.listing" @confirm="confirmOne" />
  </div>
</template>

<style scoped>
.systems { display: grid; gap: var(--space-3); }
.sub { margin: var(--space-2) 0 0; font-size: var(--text-md); }
.list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-3); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.row.small { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; padding: var(--space-2) var(--space-3); }
.pick { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; font-weight: var(--weight-medium); }
.pick input { width: 18px; height: 18px; accent-color: var(--accent); }
.why { grid-column: 1 / -1; margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.state { grid-row: 1; grid-column: 2; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-2); }
.bar { display: inline-block; width: 72px; height: 6px; border-radius: var(--radius-full); background: var(--surface-2); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--accent); transition: width var(--slow) var(--ease); }
.problem { grid-column: 1 / -1; margin: 0; color: var(--danger); font-size: var(--text-sm); }
.links { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
.link { color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.link:hover { text-decoration: underline; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.note { font-size: var(--text-xs); }
@media (max-width: 520px) { .row { grid-template-columns: minmax(0, 1fr); } .state { grid-row: auto; grid-column: 1; justify-content: flex-start; } }
</style>
