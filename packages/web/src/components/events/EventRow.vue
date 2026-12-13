<script setup lang="ts">
/**
 * One event in a list (the log, the live tail, "Events about this"): its title, what kind of event it is and from
 * which system, who caused it and when; marked when it is a test, when a trigger's run caused it, and when it is
 * someone's personal event whose details open only on purpose. The whole row opens the event.
 */
import type { EventLogItem } from '@fnloom/core';
import { RouterLink, type RouteLocationRaw } from 'vue-router';
import type { NameOf } from '../../state/actor-names.ts';
import { UiBadge, fullTime, relativeTime } from '../../ui/index.ts';
import { eventWords } from './logic.ts';

withDefaults(defineProps<{
  item: EventLogItem;
  to: RouteLocationRaw;
  now: number;
  nameOf?: NameOf;
  /** Just arrived on the live tail. */
  fresh?: boolean;
}>(), { nameOf: (actor: string) => actor, fresh: false });
</script>

<template>
  <RouterLink :to="to" class="event" :class="{ fresh }" data-testid="event-row" :data-event="item.name">
    <span class="title">{{ item.title }}</span>
    <span class="meta">
      <span class="kind">{{ eventWords(item.name) }}</span>
      <span class="dim">· {{ item.system }}</span>
      <span v-if="item.actor" class="dim">· {{ nameOf(item.actor) }}</span>
      <time class="when" :datetime="new Date(item.at).toISOString()" :title="fullTime(item.at)">{{ relativeTime(item.at, now) }}</time>
    </span>
    <span v-if="item.test || item.withheld || item.depth > 0" class="marks">
      <UiBadge v-if="item.test" tone="accent">Test</UiBadge>
      <UiBadge v-if="item.depth > 0" title="A trigger's run caused it">From a trigger</UiBadge>
      <UiBadge v-if="item.withheld" tone="warn" title="Someone's personal event: its details open only on purpose">Personal</UiBadge>
    </span>
  </RouterLink>
</template>

<style scoped>
.event {
  display: grid; gap: 2px; padding: var(--space-2) var(--space-3); color: var(--text); text-decoration: none; min-width: 0;
  border-radius: var(--radius); transition: background var(--fast);
}
.event:hover { background: var(--surface-2); }
.event:focus-visible { outline: none; box-shadow: inset var(--ring); }
.event.fresh { animation: arrive 1.2s ease-out; }
@keyframes arrive { from { background: var(--accent-soft); } to { background: transparent; } }
@media (prefers-reduced-motion: reduce) { .event.fresh { animation: none; } }
.title { font-size: var(--text-sm); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 var(--space-1); font-size: var(--text-xs); color: var(--text-dim); min-width: 0; }
.kind { color: var(--text-dim); }
.dim { color: var(--text-faint); overflow-wrap: anywhere; }
.when { margin-left: auto; color: var(--text-faint); white-space: nowrap; }
.marks { display: flex; flex-wrap: wrap; gap: var(--space-1); }
</style>
