<script setup lang="ts">
/**
 * The event log a system page draws (`SharedComponents.Events`, `EventsProps`): the app's own, as the person may see
 * it, each row opening the event's own page (`/event/<id>`).
 */
import type { EventsProps } from '@fnloom/sdk';
import { links } from '../app/routes.ts';
import EventFeed from '../components/events/EventFeed.vue';

withDefaults(defineProps<EventsProps>(), { event: '', subject: undefined, live: true });
</script>

<template>
  <EventFeed :event-to="links.event" :event="event" :subject="subject" :live="live" />
</template>
