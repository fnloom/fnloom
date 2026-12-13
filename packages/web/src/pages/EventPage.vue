<script setup lang="ts">
/**
 * One event (`/event/<id>`), for anyone who may see it: where "Events about this" on a record and the rows of "My
 * events" lead. The hub answers 404 to anyone else, which reads as "No such event". Its crumb leads back to My
 * events when the triggers system is live, else to the Data page.
 */
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import AppPage from '../app/AppPage.vue';
import { links } from '../app/routes.ts';
import EventDetailView from '../components/events/EventDetailView.vue';
import { TRIGGERS } from '../components/events/logic.ts';
import { useStores } from '../state/stores.ts';
import { UiIcon } from '../ui/index.ts';

const route = useRoute();
const { session, pages: systemPages } = useStores();
const id = computed(() => String(route.params['id'] ?? ''));
const admin = computed(() => session.user.value?.role === 'admin');
const mine = computed(() => (systemPages.page(TRIGGERS, 'events') === undefined ? undefined : links.systemPage(TRIGGERS, 'events')));
</script>

<template>
  <AppPage title="Event" description="What happened, where it came from, and what it caused." width="readable" keep-title>
    <template #crumb>
      <RouterLink v-if="mine" :to="mine" class="crumb" data-testid="back-to-events"><UiIcon name="chevron-left" :size="14" />My events</RouterLink>
      <RouterLink v-else :to="links.data()" class="crumb"><UiIcon name="chevron-left" :size="14" />Data</RouterLink>
    </template>
    <EventDetailView :id="id" :event-to="links.event" :admin="admin" />
  </AppPage>
</template>

<style scoped>
.crumb { display: inline-flex; align-items: center; gap: 2px; color: var(--text-dim); font-size: var(--text-sm); text-decoration: none; }
.crumb:hover { color: var(--accent); }
</style>
