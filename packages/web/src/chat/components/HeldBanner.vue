<script setup lang="ts">
/**
 * On the latest turn whose fns were refused because their system waits for review (`heldBanners`): a warning banner,
 * "database has changes waiting for review", with the fns the turn was refused because of it, by name. Someone who can
 * review (an admin) gets a link to that system's pending review; anyone else reads that it waits for an admin. The ×
 * dismisses it for the change it waits on.
 */
import { RouterLink } from 'vue-router';
import { links } from '../../app/routes.ts';
import { pillTarget } from '../../fns/logic/pill.ts';
import { UiBanner, UiIcon, UiIconButton } from '../../ui/index.ts';
import { heldLine, heldTail, listJoin, type HeldSystem } from '../logic/held.ts';

defineProps<{ held: HeldSystem; canReview: boolean }>();
const emit = defineEmits<{ dismiss: [] }>();
</script>

<template>
  <UiBanner tone="warn" icon="shield" class="held" data-testid="held-banner" :data-system="held.system">
    <span class="line">{{ heldLine(held, canReview) }}</span>
    <span v-if="held.fns.length > 0" class="detail" data-testid="held-fns"> · <template v-for="(fn, index) in held.fns" :key="fn">{{ listJoin(index, held.fns.length) }}<span class="fn" :title="fn">{{ pillTarget(fn).label }}</span></template> {{ heldTail(held) }}</span>
    <template #actions>
      <RouterLink v-if="canReview" class="review" :to="links.review(held.system, 'pending')" data-testid="held-review">
        Review changes<UiIcon name="chevron-right" :size="14" />
      </RouterLink>
      <UiIconButton icon="x" size="sm" label="Dismiss" data-testid="held-dismiss" @click="emit('dismiss')" />
    </template>
  </UiBanner>
</template>

<style scoped>
.held { flex-wrap: wrap; }
.line { font-weight: var(--weight-medium); }
.detail { color: var(--text-dim); overflow-wrap: anywhere; }
.review {
  display: inline-flex; align-items: center; gap: 2px; min-height: 28px; padding: 0 var(--space-2); border-radius: var(--radius-sm);
  color: var(--text); font-weight: var(--weight-medium); text-decoration: none; transition: background var(--fast) var(--ease);
}
.review:hover, .review:focus-visible { background: color-mix(in oklch, var(--warn) 16%, transparent); }
</style>
