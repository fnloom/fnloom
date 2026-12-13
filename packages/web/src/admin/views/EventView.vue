<script setup lang="ts">
/**
 * Admin › Events › Log › one event (`/admin/events/log/<id>`): the event in full as an admin sees it. Someone's
 * personal event opens without its payload; "Show details" hands it over and is recorded as an admin action.
 */
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { links } from '../../app/routes.ts';
import EventDetailView from '../../components/events/EventDetailView.vue';
import { UiIcon } from '../../ui/index.ts';

const route = useRoute();
const id = computed(() => String(route.params['id'] ?? ''));
</script>

<template>
  <AppPage title="Event" description="What happened, where it came from, and what it caused." width="readable">
    <template #crumb>
      <RouterLink :to="links.adminEventLog()" class="crumb" data-testid="back-to-log"><UiIcon name="chevron-left" :size="14" />Event log</RouterLink>
    </template>
    <EventDetailView :id="id" :event-to="links.adminEvent" admin />
  </AppPage>
</template>

<style scoped>
.crumb { display: inline-flex; align-items: center; gap: 2px; color: var(--text-dim); font-size: var(--text-sm); text-decoration: none; }
.crumb:hover { color: var(--accent); }
</style>
