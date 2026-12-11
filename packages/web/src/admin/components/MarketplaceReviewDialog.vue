<script setup lang="ts">
/**
 * A marketplace package's review before it installs (`useMarketplaceInstall`): what it is and where it came from, its
 * contract, what it asks for, the scan of its code and a paired instance it would replace. Install installs exactly
 * the package reviewed. For a system the hub has it says so (Installed · its version, and how many instances), and the
 * button is Install upgrade (vX → vY): an upgrade moves the installed system, every instance of it, to the version
 * reviewed.
 */
import type { MarketplaceListingView, MarketplaceReview } from '@fnloom/core';
import { computed } from 'vue';
import ApprovalPreview from '../../components/approvals/ApprovalPreview.vue';
import { UiBadge, UiButton, UiDialog } from '../../ui/index.ts';
import { installedLabel, vOf } from '../state/marketplace.ts';

const props = withDefaults(defineProps<{
  review: MarketplaceReview | undefined;
  /** The listing reviewed, for what the hub has installed of it. */
  listing?: MarketplaceListingView | undefined;
}>(), { listing: undefined });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ confirm: [] }>();

const installed = computed(() => (props.listing === undefined ? undefined : installedLabel(props.listing)));
const upgrade = computed(() => props.listing?.installed !== undefined && props.review !== undefined && props.review.replaces === undefined);
const label = computed(() => {
  if (props.review?.replaces !== undefined) return 'Replace and install';
  if (upgrade.value && props.listing?.installed !== undefined && props.review !== undefined) return `Install upgrade (${vOf(props.listing.installed)} → ${vOf(props.review.version)})`;
  return 'Install';
});
const every = computed(() => (upgrade.value && (props.listing?.instances ?? 0) > 1 ? `It upgrades all ${String(props.listing?.instances ?? 0)} instances.` : ''));
</script>

<template>
  <UiDialog
    v-model:open="open" :title="review?.preview.title ?? ''" width="720px"
    description="Check what it is and what it can do before it installs. The hub installs exactly this package."
  >
    <div v-if="review" class="review" data-testid="marketplace-review">
      <p v-if="installed !== undefined" class="installed">
        <UiBadge tone="ok" dot data-testid="review-installed">{{ installed }}</UiBadge>
        <span v-if="every !== ''" class="dim">{{ every }}</span>
      </p>
      <ApprovalPreview :preview="review.preview" />
    </div>
    <template #footer>
      <UiButton data-testid="review-cancel" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" :icon="review?.replaces || upgrade ? 'refresh' : 'download'" data-testid="review-install" @click="emit('confirm')">
        {{ label }}
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.review { display: grid; gap: var(--space-3); }
.installed { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; }
.dim { color: var(--text-muted); font-size: var(--text-sm); }
</style>
