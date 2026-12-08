<script setup lang="ts">
/**
 * One marketplace listing, as Browse systems and the install dialog's Marketplace choice show it: its name, version,
 * publisher and badges, what it is, and what it offers here (`listingAction`): Install or Update (the parent runs the
 * review → install flow, `useMarketplaceInstall`), Installed, a paid system's lock with why and what to do (Enter a
 * license, or About Pro/Enterprise), the command line for one nobody packaged, or, on a hub that runs on a server, the
 * command that runs a system that works with the computer it runs on on your own computer, connected to this hub.
 * `compact` is the dialog's denser row.
 */
import type { MarketplaceListingView } from '@fnloom/core';
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiButton, UiCodeBlock } from '../../ui/index.ts';
import { commandLineOf, editionUrl, listingAction, listingVersion, lockedNote, runCommandOf, sourceLabel } from '../state/marketplace.ts';

const props = withDefaults(defineProps<{
  listing: MarketplaceListingView;
  /** This hub has a license (`hasLicense`). */
  licensed: boolean;
  /** This hub's public URL, for the command that runs a system on your own computer. */
  hubUrl?: string | undefined;
  /** Say which source listed it (more than one source is on). */
  showSource?: boolean;
  compact?: boolean;
}>(), { hubUrl: undefined, showSource: false, compact: false });
const emit = defineEmits<{ install: []; leave: [] }>();

const { marketplace: market } = useStores();
const router = useRouter();
const action = computed(() => listingAction(props.listing));
const locked = computed(() => lockedNote(props.listing, props.licensed));
const key = computed(() => `${props.listing.source}/${props.listing.name}`);
const here = typeof window === 'undefined' ? undefined : window.location.origin;

async function enterLicense(): Promise<void> {
  emit('leave');
  await router.push(links.settings('license'));
}
</script>

<template>
  <div class="listing" :class="{ compact }" :data-testid="`listing-${listing.name}`" :data-action="action">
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
      <template v-else-if="action === 'installed'">
        <UiBadge tone="ok" dot>Installed {{ listing.installed }}</UiBadge>
      </template>
      <UiButton
        v-else variant="primary" :icon="action === 'update' ? 'refresh' : 'download'" :size="compact ? 'sm' : 'md'"
        :loading="market.busy.value === key" :disabled="market.busy.value !== ''"
        :data-testid="`install-${listing.name}`" @click="emit('install')"
      >
        {{ action === 'update' ? `Update to ${listingVersion(listing) ?? 'the newest'}` : 'Install' }}
      </UiButton>
      <a v-if="listing.homepage !== undefined" class="homepage" :href="listing.homepage" target="_blank" rel="noopener noreferrer">About it</a>
    </div>
  </div>
</template>

<style scoped>
.listing { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); align-content: start; min-width: 0; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.listing.compact { gap: var(--space-1); padding: var(--space-3); border-radius: var(--radius-md); }
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.titles { min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.compact .title { font-size: var(--text-sm); }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 2px 0 0; color: var(--text-muted); font-size: var(--text-xs); }
.name { font-family: var(--font-mono); }
.badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
.description { margin: 0; color: var(--text); }
.compact .description { font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.actions :deep(.ui-code), .actions > .hint { flex-basis: 100%; min-width: 0; }
.locked, .hint { color: var(--text-muted); font-size: var(--text-sm); }
.homepage { margin-left: auto; font-size: var(--text-sm); }
</style>
