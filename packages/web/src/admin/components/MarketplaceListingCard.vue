<script setup lang="ts">
/**
 * One marketplace listing, as Browse systems and the install dialog's Marketplace choice show it: its name, version,
 * publisher and badges (Installed · its version and instance count when the hub has it), what it is, and what it
 * offers here (`listingAction`, `listingButton`): Install, or Update (vX → vY) (the parent runs the review →
 * install flow, `useMarketplaceInstall`; an upgrade moves the installed system, never adds an instance), a disabled
 * Installed · vX for the version installed, a disabled Install downgrade for an older one (downgrades aren't
 * supported), Add another instance for an installed system that runs many (on its page), a paid system's lock with
 * why and what to do (Enter a license, or About Pro/Enterprise), the command line for one nobody packaged, or, on a
 * hub that runs on a server, the command that runs a system that works with the computer it runs on on your own
 * computer, connected to this hub.
 * `compact` is the dialog's denser row. Its title and Details lead to the listing's details page (its fns, sign-ins,
 * README and screenshots); on that page (`detailed`) they are left out.
 */
import { SystemName, type MarketplaceListingView } from '@fnloom/core';
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiButton, UiCodeBlock } from '../../ui/index.ts';
import { commandLineOf, editionUrl, installedLabel, listingAction, listingButton, listingVersion, lockedNote, runCommandOf, sourceLabel, vOf } from '../state/marketplace.ts';

const props = withDefaults(defineProps<{
  listing: MarketplaceListingView;
  /** This hub has a license (`hasLicense`). */
  licensed: boolean;
  /** This hub's public URL, for the command that runs a system on your own computer. */
  hubUrl?: string | undefined;
  /** Say which source listed it (more than one source is on). */
  showSource?: boolean;
  compact?: boolean;
  /** Drawn on the listing's own details page: no link to it. */
  detailed?: boolean;
}>(), { hubUrl: undefined, showSource: false, compact: false, detailed: false });
const emit = defineEmits<{ install: []; leave: [] }>();

const { marketplace: market } = useStores();
const router = useRouter();
const action = computed(() => listingAction(props.listing));
const locked = computed(() => lockedNote(props.listing, props.licensed));
const button = computed(() => listingButton(props.listing, action.value));
const installedText = computed(() => installedLabel(props.listing));
/** The version listed (the one Install installs). */
const listed = computed(() => { const version = listingVersion(props.listing); return version === undefined ? undefined : vOf(version); });
const offersInstall = computed(() => ['install', 'upgrade', 'installed', 'downgrade'].includes(action.value));
/** Another instance of an installed system that runs many is added on its page (Instances › Install another). */
const anotherInstance = computed(() => props.listing.installed !== undefined && props.listing.instanceMode === 'many' && offersInstall.value);
const key = computed(() => `${props.listing.source}/${props.listing.name}`);
const here = typeof window === 'undefined' ? undefined : window.location.origin;

async function addInstance(): Promise<void> {
  emit('leave');
  await router.push(links.system(SystemName.parse(props.listing.name), 'instances'));
}

/** The listing's details page. */
const detailsLink = computed(() => links.marketplaceListing(props.listing.source, props.listing.name));

async function openDetails(): Promise<void> {
  emit('leave');
  await router.push(detailsLink.value);
}

async function enterLicense(): Promise<void> {
  emit('leave');
  await router.push(links.settings('license'));
}
</script>

<template>
  <div class="listing" :class="{ compact }" :data-testid="`listing-${listing.name}`" :data-action="action">
    <div class="head">
      <div class="titles">
        <h3 class="title">
          <span v-if="detailed">{{ listing.title ?? listing.name }}</span>
          <a v-else :href="router.resolve(detailsLink).href" class="title-link" :data-testid="`details-${listing.name}`" @click.prevent="openDetails">{{ listing.title ?? listing.name }}</a>
        </h3>
        <p class="meta">
          <span v-if="listing.title !== undefined" class="name">{{ listing.name }}</span>
          <span v-if="listed !== undefined" data-testid="listed-version">{{ listed }}</span>
          <span v-if="listing.publisher !== undefined">by {{ listing.publisher }}</span>
          <span v-if="listing.downloads > 0">{{ listing.downloads }} installs</span>
          <span v-if="showSource">{{ sourceLabel(listing.source) }}</span>
        </p>
      </div>
      <div class="badges">
        <UiBadge v-if="installedText !== undefined" tone="ok" dot data-testid="installed-badge">{{ installedText }}</UiBadge>
        <UiBadge v-if="listing.verifiedPublisher" tone="ok">Verified publisher</UiBadge>
        <UiBadge v-if="listing.reviewed" tone="accent">Reviewed</UiBadge>
        <UiBadge v-if="listing.edition !== undefined" tone="accent">{{ listing.edition === 'enterprise' ? 'Enterprise' : 'Pro' }}</UiBadge>
      </div>
    </div>
    <p class="description">{{ listing.description }}</p>
    <div class="actions">
      <template v-if="action === 'locked'">
        <span class="locked" data-testid="locked-note">{{ locked.text }}</span>
        <UiButton v-if="locked.action === 'enter-license'" icon="key" :size="compact ? 'sm' : 'md'" data-testid="enter-license" @click="enterLicense">Enter a license</UiButton>
        <a v-else class="edition" :href="editionUrl(listing)" target="_blank" rel="noopener noreferrer" data-testid="edition-link">{{ listing.edition === 'enterprise' ? 'About Enterprise' : 'About Pro' }}</a>
      </template>
      <template v-else-if="action === 'command-line'">
        <span class="hint">Not packaged for the marketplace yet. Install it from the command line:</span>
        <UiCodeBlock :code="commandLineOf(listing) ?? ''" />
      </template>
      <template v-else-if="action === 'machine'">
        <span class="locked" data-testid="machine-note">Runs on your own computer</span>
        <span class="hint">It works with the computer it runs on, and this hub runs on a server. Run it on your computer, connected to this hub:</span>
        <UiCodeBlock :code="runCommandOf(listing, hubUrl, here)" data-testid="run-command" />
      </template>
      <template v-else>
        <span class="press" :title="button.reason">
          <UiButton
            :variant="button.disabled ? 'secondary' : 'primary'" :icon="button.icon" :size="compact ? 'sm' : 'md'"
            :loading="market.busy.value === key" :disabled="button.disabled || market.busy.value !== ''"
            :aria-label="button.reason === undefined ? undefined : `${button.label}: ${button.reason}`"
            :data-testid="`install-${listing.name}`" @click="emit('install')"
          >
            {{ button.label }}
          </UiButton>
        </span>
        <span v-if="action === 'downgrade'" class="hint" data-testid="downgrade-note">{{ button.reason }}</span>
        <UiButton v-if="anotherInstance" variant="ghost" icon="plus" :size="compact ? 'sm' : 'md'" data-testid="add-another-instance" @click="addInstance">Add another instance</UiButton>
      </template>
      <UiButton v-if="!detailed" variant="ghost" icon="info" :size="compact ? 'sm' : 'md'" :data-testid="`open-details-${listing.name}`" @click="openDetails">Details</UiButton>
      <a v-if="listing.homepage !== undefined" class="homepage" :href="listing.homepage" target="_blank" rel="noopener noreferrer">About it</a>
    </div>
  </div>
</template>

<style scoped>
.listing { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); align-content: start; min-width: 0; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.listing.compact { gap: var(--space-1); padding: var(--space-3); border-radius: var(--radius); }
/* the badges go under the name when both don't fit a line (a phone, a long Installed badge), never squeezing the name */
.head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.titles { flex: 1 1 12rem; min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.compact .title { font-size: var(--text-sm); }
.title-link { color: inherit; text-decoration: none; }
.title-link:hover { color: var(--accent); text-decoration: underline; }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 2px 0 0; color: var(--text-muted); font-size: var(--text-xs); }
.name { font-family: var(--font-mono); }
.badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
.description { margin: 0; color: var(--text); }
.compact .description { font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.actions :deep(.ui-code), .actions > .hint { flex-basis: 100%; min-width: 0; }
.locked, .hint { color: var(--text-muted); font-size: var(--text-sm); }
.press { display: inline-flex; min-width: 0; }
.press :deep(.label) { white-space: normal; text-align: left; }
.homepage { margin-left: auto; font-size: var(--text-sm); }
</style>
