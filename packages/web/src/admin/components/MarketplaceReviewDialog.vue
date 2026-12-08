<script setup lang="ts">
/**
 * A marketplace package's review before it installs (`useMarketplaceInstall`): what it is and where it came from, its
 * contract, what it asks for, the scan of its code and a paired instance it would replace. Install installs exactly
 * the package reviewed.
 */
import type { MarketplaceReview } from '@fnloom/core';
import ApprovalPreview from '../../components/approvals/ApprovalPreview.vue';
import { UiButton, UiDialog } from '../../ui/index.ts';

defineProps<{ review: MarketplaceReview | undefined }>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ confirm: [] }>();
</script>

<template>
  <UiDialog
    v-model:open="open" :title="review?.preview.title ?? ''" width="720px"
    description="Check what it is and what it can do before it installs. The hub installs exactly this package."
  >
    <div v-if="review" data-testid="marketplace-review">
      <ApprovalPreview :preview="review.preview" />
    </div>
    <template #footer>
      <UiButton data-testid="review-cancel" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" :icon="review?.replaces ? 'refresh' : 'download'" data-testid="review-install" @click="emit('confirm')">
        {{ review?.replaces ? 'Replace and install' : 'Install' }}
      </UiButton>
    </template>
  </UiDialog>
</template>
