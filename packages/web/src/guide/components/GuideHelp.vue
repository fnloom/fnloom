<script setup lang="ts">
/**
 * The **?** in a page's header: starts the tour of that page (the page's `AppPage` names it). Shows only
 * inside the app (with its stores), for a tour this person sees.
 */
import { computed } from 'vue';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiIconButton } from '../../ui/index.ts';
import { stepsFor, tourOf } from '../logic/tours.ts';

const props = defineProps<{ tour: string }>();
const stores = useStoresIfAny();
const admin = computed(() => stores?.session.user.value?.role === 'admin');
const found = computed(() => {
  const tour = tourOf(props.tour);
  return tour === undefined || (tour.admin === true && !admin.value) || stepsFor(tour, admin.value).length === 0 ? undefined : tour;
});
</script>

<template>
  <UiIconButton
    v-if="stores && found" icon="info" :label="`Tour: ${found.title}`" :title="`Tour: ${found.title}`" data-testid="guide-help" :data-tour="found.id"
    @click="stores.guide.startTour(found.id)"
  />
</template>
