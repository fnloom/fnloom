<script setup lang="ts">
/**
 * The admin area's sections as a strip of links, a link a group: the open group shows each of its sections, so the
 * strip stays short at any width. It is a `UiScrollStrip` of pills: it scrolls sideways when it still doesn't fit
 * (phones), with an arrow beside it at an end with more beyond it, and keeps the current section in view.
 */
import { computed } from 'vue';
import { UiIcon, UiScrollStrip, countLabel } from '../../ui/index.ts';
import type { AdminNavGroup } from '../logic/nav.ts';

const props = defineProps<{ groups: readonly AdminNavGroup[] }>();

/** Whether a group shows its sections: it is open and has more than one. */
const opened = (group: AdminNavGroup): boolean => group.active && group.entries.length > 1;
/** The current section, which the strip keeps in view. */
const current = computed(() => props.groups.flatMap((g) => g.entries).find((e) => e.active)?.id);
</script>

<template>
  <nav class="admin-nav" aria-label="Admin">
    <UiScrollStrip tag="ul" noun="the admin sections" testid="admin-nav" :active="current" :count="groups.length">
      <li v-for="group in groups" :key="group.id" :class="{ 'ui-pill-group': opened(group) }" :data-group="group.id">
        <template v-if="opened(group)">
          <RouterLink
            v-for="(entry, at) in group.entries" :key="entry.id" :to="entry.to" class="ui-pill" :class="{ active: entry.active }"
            :aria-current="entry.active ? 'page' : undefined" :data-testid="`admin-nav-${entry.id}`"
          >
            <UiIcon v-if="at === 0" :name="group.icon" :size="16" />
            <span>{{ entry.label }}</span>
            <span v-if="entry.tag" class="tag">{{ entry.tag }}</span>
            <span v-if="entry.count > 0" class="count" :aria-label="`${entry.count} waiting`">{{ countLabel(entry.count) }}</span>
          </RouterLink>
        </template>
        <RouterLink
          v-else :to="group.to" class="ui-pill" :class="{ active: group.active }" :aria-current="group.active ? 'page' : undefined"
          :data-testid="group.entries.length === 1 ? `admin-nav-${group.entries[0]?.id}` : `admin-nav-group-${group.id}`"
        >
          <UiIcon :name="group.icon" :size="16" />
          <span>{{ group.entries.length === 1 ? group.entries[0]?.label : group.label }}</span>
          <span v-if="group.entries.length === 1 && group.entries[0]?.tag" class="tag">{{ group.entries[0]?.tag }}</span>
          <span v-if="group.count > 0" class="count" :aria-label="`${group.count} waiting`">{{ countLabel(group.count) }}</span>
        </RouterLink>
      </li>
    </UiScrollStrip>
  </nav>
</template>

<style scoped>
.admin-nav { position: sticky; top: 0; z-index: 5; min-width: 0; border-bottom: 1px solid var(--border); background: var(--bg); }
/* the bar's strip reaches the page's edges, its pills lined up with the page's content */
.admin-nav .ui-scroll-strip { --strip-pad-x: var(--space-5); --strip-pad-y: var(--space-2); --strip-bleed: 0px; }
.admin-nav .ui-scroll-strip :deep(.arrow.start) { margin-left: var(--space-1); }
.admin-nav .ui-scroll-strip :deep(.arrow.end) { margin-right: var(--space-1); }
.count { min-width: 18px; padding: 0 5px; border-radius: var(--radius-full); background: var(--accent); color: var(--on-accent); font-size: 11px; font-weight: var(--weight-strong); line-height: 18px; text-align: center; }
/* a locked page fnloom Pro adds: a quiet word, not a call to act */
.tag { padding: 0 6px; border: 1px solid var(--border-strong); border-radius: var(--radius-full); color: var(--text-dim); font-size: 10px; font-weight: var(--weight-medium); line-height: 16px; }
@media (max-width: 759.98px) { .admin-nav .ui-scroll-strip { --strip-pad-x: var(--space-4); } }
</style>
