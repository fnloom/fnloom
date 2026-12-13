<script setup lang="ts">
/**
 * Admin › Events › Log (`/admin/events/log`): every event on the hub as it happens (the live tail, with a pause) and
 * the history below, filtered by event, system, person and words, or searched by meaning. Admins see every event;
 * someone's personal event lists with its title only, its details opening on purpose.
 */
import AppPage from '../../app/AppPage.vue';
import { links, ROUTES } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import EventFeed from '../../components/events/EventFeed.vue';

const query = useRouteQuery(ROUTES.adminEventLog);
const event = query.text('event');
</script>

<template>
  <AppPage title="Event log" description="What happens on the hub, as it happens: every system's events and the hub's own.">
    <EventFeed :event-to="links.adminEvent" :event="event" admin />
  </AppPage>
</template>
