<script setup lang="ts">
/**
 * "My events" (`/s/hooks/events`): what happens on the hub that the person may see, live as it happens (with a
 * pause) and the history below, filtered and searched, each opening the event's own page. It is here because it is
 * where hooks start from: "Make a hook" opens the builder, on the event the filter names when it names one.
 */
import type { PageViewOf } from '@fnloom/sdk';
import { computed } from 'vue';
import type { HooksContract } from '../shared/index.ts';
import { HOOK_PAGES } from './logic.ts';

const props = defineProps<PageViewOf<HooksContract>>();
const host = props.host;
const { Frame, Events, Button } = host.components;
const event = computed(() => host.query.get('event') ?? '');
</script>

<template>
  <Frame title="My events" description="What happens on the hub that you may see, as it happens. Hooks react to these." width="wide" keep-title>
    <template #actions>
      <Button size="sm" variant="primary" icon="plus" data-testid="my-events-make" @click="host.go({ page: HOOK_PAGES.new, query: event ? { events: event } : {} })">Make a hook</Button>
    </template>
    <Events :event="event" data-testid="my-events" />
  </Frame>
</template>
