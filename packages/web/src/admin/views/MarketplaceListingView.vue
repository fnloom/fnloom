<script setup lang="ts">
/**
 * One marketplace listing's details (Browse systems › a listing): the listing as its card shows it, with Install (the
 * same review → install flow as the list, `useMarketplaceInstall`) or its installed state; the screenshots the system
 * ships (click to see one large); its `marketplace/README.md`, drawn by the chat's markdown renderer (no HTML from the
 * source reaches the page); and what its contract declares (`MarketplaceDetails`): its fns by API group with what each
 * can do (reads, changes, deletes, sends, asks first, cost), the providers it signs people in to with each scope in
 * words, its records, source kinds and config fields, and what else it needs. A listing nobody packaged, or a paid one
 * whose package isn't here, shows why its details aren't known.
 */
import type { MarketplaceScreenshot } from '@fnloom/core';
import { SystemName } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiIcon, UiMarkdown, UiSkeleton } from '../../ui/index.ts';
import UiImageViewer from '../../ui/UiImageViewer.vue';
import MarketplaceListingCard from '../components/MarketplaceListingCard.vue';
import MarketplaceReviewDialog from '../components/MarketplaceReviewDialog.vue';
import { useMarketplaceInstall } from '../state/marketplace-install.ts';
import { editionLabel, fnAbilities, hasLicense } from '../state/marketplace.ts';

const { marketplace: market, license } = useStores();
const route = useRoute();
const router = useRouter();
const source = computed(() => String(route.params['source'] ?? ''));
const name = computed(() => String(route.params['name'] ?? ''));
const view = computed(() => market.details.value);
const listing = computed(() => (view.value?.listing.source === source.value && view.value.listing.name === name.value ? view.value.listing : undefined));
const details = computed(() => (listing.value === undefined ? undefined : view.value?.details));
const licensed = computed(() => hasLicense(license.view.value));
const fnCount = computed(() => details.value?.groups.reduce((sum, group) => sum + group.fns.length, 0) ?? 0);

const load = (): Promise<void> => market.loadDetails(source.value, name.value);
onMounted(() => { void load(); void license.load(); });
watch([source, name], () => { void load(); });

const { reviewing, reviewOpen, start, confirm } = useMarketplaceInstall({
  words: () => '',
  installed: async (one) => { await load(); await router.push(links.system(SystemName.parse(one.name))); },
});

const shown = ref<MarketplaceScreenshot | undefined>(undefined);
const viewerOpen = computed({ get: () => shown.value !== undefined, set: (open: boolean) => { if (!open) shown.value = undefined; } });

/** The mode's words, for a group's count line. */
const MODE_WORDS = { read: 'read', write: 'change', delete: 'delete' } as const;
function groupLine(fns: readonly { mode: 'read' | 'write' | 'delete' }[]): string {
  const counts = (['read', 'write', 'delete'] as const).map((mode) => ({ mode, count: fns.filter((fn) => fn.mode === mode).length })).filter((one) => one.count > 0);
  return counts.map((one) => `${String(one.count)} ${MODE_WORDS[one.mode]}`).join(' · ');
}
</script>

<template>
  <AppPage :title="listing?.title ?? name" keep-title width="wide" description="">
    <template #crumb>
      <RouterLink :to="links.marketplace()" class="crumb" data-testid="back-to-marketplace"><UiIcon name="chevron-left" :size="14" />Browse systems</RouterLink>
    </template>

    <UiBanner v-if="market.detailing.problem.value !== '' && listing === undefined" tone="danger" data-testid="details-problem">
      {{ market.detailing.problem.value }}
      <UiButton size="sm" variant="secondary" @click="load">Try again</UiButton>
    </UiBanner>

    <div v-if="listing === undefined && market.detailing.problem.value === ''" class="loading" data-testid="details-loading">
      <UiSkeleton :lines="6" />
    </div>

    <div v-else-if="listing !== undefined" class="details" data-testid="marketplace-details">
      <MarketplaceListingCard :listing="listing" :licensed="licensed" detailed @install="start(listing)" />

      <ul class="facts" data-testid="details-facts">
        <li><span class="fact-label">Edition</span><UiBadge :tone="listing.edition === undefined ? 'ok' : 'accent'" data-testid="details-edition">{{ editionLabel(listing) }}</UiBadge></li>
        <li v-if="details !== undefined || listing.version !== undefined"><span class="fact-label">Version</span><span>{{ details?.version ?? listing.version }}</span></li>
        <li v-if="listing.publisher !== undefined"><span class="fact-label">Publisher</span><span>{{ listing.publisher }}<template v-if="listing.verifiedPublisher"> (verified)</template></span></li>
        <li><span class="fact-label">Runs</span><span>{{ listing.runsOn === 'machine' ? 'On a computer of yours (it works with its files or programs)' : 'Anywhere the hub runs' }}</span></li>
        <li v-if="details?.contract === true"><span class="fact-label">Fns</span><span>{{ fnCount }}</span></li>
      </ul>

      <UiBanner v-if="view?.note !== undefined" tone="neutral" data-testid="details-note">{{ view.note }}</UiBanner>

      <template v-if="details !== undefined">
        <section v-if="details.screenshots.length > 0" class="section" data-testid="details-screenshots">
          <h2>Screenshots <span v-if="details.screenshots.length > 1" class="dim">{{ details.screenshots.length }}</span></h2>
          <div class="shots">
            <button v-for="shot in details.screenshots" :key="shot.path" type="button" class="shot" :aria-label="`Open ${shot.title} large`" data-testid="details-screenshot" @click="shown = shot">
              <img :src="shot.src" :alt="shot.title" loading="lazy" />
              <span class="shot-title">{{ shot.title }}</span>
            </button>
          </div>
        </section>

        <section v-if="details.readme !== undefined" class="section readme" aria-label="About it" data-testid="details-readme">
          <UiMarkdown :source="details.readme" />
        </section>

        <section v-if="details.signIns.length > 0 || details.connect !== undefined" class="section" data-testid="details-sign-ins">
          <h2>Signs in to</h2>
          <div v-for="signIn in details.signIns" :key="`${signIn.provider}/${signIn.what}`" class="sign-in" :data-testid="`sign-in-${signIn.provider}`">
            <h3>{{ signIn.label }} <span class="dim">for {{ signIn.what }}</span></h3>
            <p class="dim">Each person signs in with their own account. It asks {{ signIn.label }} to let it:</p>
            <ul class="scopes">
              <li v-for="scope in signIn.scopes" :key="scope.scope"><span>{{ scope.words }}</span><code class="scope" :title="scope.scope">{{ scope.scope }}</code></li>
            </ul>
            <template v-if="signIn.connectScopes !== undefined">
              <p class="dim">Through fnloom Connect (fnloom.com) it asks for less:</p>
              <ul class="scopes">
                <li v-for="scope in signIn.connectScopes" :key="scope.scope"><span>{{ scope.words }}</span><code class="scope" :title="scope.scope">{{ scope.scope }}</code></li>
              </ul>
            </template>
            <p v-if="signIn.ownAppOnly" class="note">It signs in only through your hub's own {{ signIn.label }} app (fnloom Connect never asks for these).</p>
            <p v-if="signIn.tokenPaste" class="note">A person may paste a token instead.</p>
          </div>
          <div v-if="details.connect !== undefined" class="sign-in" data-testid="details-connect">
            <h3>{{ details.connect.title }}</h3>
            <p class="dim">{{ details.connect.description }} {{ details.connect.how === 'form' ? 'Each person enters their own key.' : 'Each person signs in on its page.' }}</p>
          </div>
        </section>

        <section v-if="details.groups.length > 0" class="section" data-testid="details-fns">
          <h2>What it can do</h2>
          <div v-for="group in details.groups" :key="group.name" class="group" :data-testid="`fn-group-${group.name}`">
            <h3>{{ group.title }} <span class="dim">{{ groupLine(group.fns) }}</span></h3>
            <p v-if="group.description !== ''" class="dim">{{ group.description }}</p>
            <ul class="fns">
              <li v-for="fn in group.fns" :key="fn.name" class="fn" :data-testid="`details-fn-${fn.name}`">
                <div class="fn-head">
                  <code class="fn-name">{{ fn.name }}</code>
                  <span class="chips">
                    <UiBadge v-for="ability in fnAbilities(fn)" :key="ability.key" :tone="ability.tone" :title="ability.title" :data-ability="ability.key">{{ ability.label }}</UiBadge>
                  </span>
                </div>
                <p class="fn-text">{{ fn.description }}</p>
              </li>
            </ul>
          </div>
        </section>

        <section v-if="details.records.length > 0 || details.sources.length > 0" class="section" data-testid="details-data">
          <h2>What it keeps</h2>
          <ul class="plain">
            <li v-for="record in details.records" :key="record.name">
              <strong>{{ record.name }}</strong> <span class="dim">({{ record.owner === 'person' ? 'each person’s own' : 'shared' }} {{ record.shape === 'table' ? 'records' : 'value' }})</span>: {{ record.description }}
            </li>
            <li v-for="kind in details.sources" :key="kind.kind"><strong>{{ kind.label }}</strong> <span class="dim">(a context source)</span>: {{ kind.about }}</li>
          </ul>
        </section>

        <section v-if="details.config.fields.length > 0 || details.config.page" class="section" data-testid="details-config">
          <h2>Config</h2>
          <p class="dim">{{ details.config.page ? 'An admin sets it up on its own config page (pictured above, when it ships a screenshot).' : 'An admin sets it up with the hub’s config form.' }}</p>
          <ul class="plain config">
            <li v-for="field in details.config.fields" :key="field.name">
              <strong>{{ field.name }}</strong>
              <UiBadge v-if="field.required" tone="warn">Required</UiBadge>
              <UiBadge v-if="field.secret" tone="neutral">Kept secret</UiBadge>
              <template v-if="field.about !== ''">: {{ field.about }}</template>
            </li>
          </ul>
        </section>

        <section v-if="details.requires.length > 0 || details.hosts.length > 0 || details.permissions.length > 0" class="section" data-testid="details-needs">
          <h2>What else it needs</h2>
          <ul class="plain">
            <li v-if="details.requires.length > 0">Other systems: {{ details.requires.join(', ') }}</li>
            <li v-if="details.hosts.length > 0">Reaches: {{ details.hosts.join(', ') }}</li>
            <li v-if="details.permissions.length > 0">Asks to: {{ details.permissions.join(', ').toLowerCase() }}</li>
          </ul>
        </section>

        <UiBanner v-if="!details.contract" tone="neutral">Its package carries no contract, so what it adds shows when it connects, for review before it goes live.</UiBanner>
      </template>
    </div>

    <UiImageViewer v-if="shown !== undefined" v-model:open="viewerOpen" :src="shown.src" :alt="shown.title" />
    <MarketplaceReviewDialog v-model:open="reviewOpen" :review="reviewing?.review" :listing="reviewing?.listing" @confirm="confirm" />
  </AppPage>
</template>

<style scoped>
.crumb { display: inline-flex; align-items: center; gap: 2px; margin-left: -2px; color: var(--text-dim); font-weight: var(--weight-medium); text-decoration: none; }
.crumb:hover { color: var(--text); }
.details { display: grid; gap: var(--space-5); min-width: 0; max-width: 1100px; }
.loading { max-width: 1100px; }
.facts { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-5); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
.facts li { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; }
.fact-label { color: var(--text-muted); }
.section { display: grid; gap: var(--space-2); min-width: 0; }
.section h2 { margin: 0; font-size: var(--text-lg); font-weight: var(--weight-strong); }
.section h3 { margin: var(--space-2) 0 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.dim { color: var(--text-muted); font-weight: var(--weight-normal, 400); }
.section p { margin: 0; }
/* a strip that scrolls sideways, so up to ten shots stay one row on a desktop and a phone alike */
.shots { display: grid; grid-auto-flow: column; grid-auto-columns: min(85%, 340px); gap: var(--space-3); overflow-x: auto; overscroll-behavior-x: contain; scroll-snap-type: x mandatory; padding-bottom: var(--space-2); }
.shot { display: grid; align-content: start; scroll-snap-align: start; gap: var(--space-1); padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); color: inherit; font: inherit; text-align: left; cursor: zoom-in; }
.shot:hover { border-color: var(--accent); }
.shot:focus-visible { outline: none; box-shadow: var(--ring); }
.shot img { display: block; width: 100%; aspect-ratio: 16 / 10; object-fit: cover; object-position: top left; border-radius: var(--radius-md); background: var(--surface-2); }
.shot-title { color: var(--text-muted); font-size: var(--text-sm); }
.readme { padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.sign-in { display: grid; gap: var(--space-1); padding: var(--space-3) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.sign-in h3 { margin: 0; }
.scopes { display: grid; gap: var(--space-1); margin: 0; padding-left: 1.25em; }
.scopes li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px var(--space-2); min-width: 0; }
.scope { overflow-wrap: anywhere; color: var(--text-muted); font: var(--text-xs) var(--mono); }
.note { color: var(--text-muted); font-size: var(--text-sm); }
.group { display: grid; gap: var(--space-1); min-width: 0; }
.fns { display: grid; margin: var(--space-1) 0 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.fn { display: grid; gap: 2px; min-width: 0; padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--border); }
.fn:last-child { border-bottom: 0; }
.fn-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-1) var(--space-2); min-width: 0; }
.fn-name { overflow-wrap: anywhere; font: var(--text-sm) var(--mono); font-weight: var(--weight-medium); }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.fn-text { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.plain { display: grid; gap: var(--space-1); margin: 0; padding-left: 1.25em; }
.config li > :deep(.ui-badge) { margin-left: var(--space-1); }
</style>
