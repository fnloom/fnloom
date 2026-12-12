<script setup lang="ts">
/**
 * The admin area's sections as a strip of links, a link a group: the open group shows each of its sections, so the
 * strip stays short at any width. It scrolls sideways when it still doesn't fit (phones), fading at an end with more
 * beyond it, where an arrow pages it on (as the app's tabs do), and keeps the current section in view.
 */
import { nextTick, onMounted, ref, watch } from 'vue';
import { UiIcon, countLabel, useMoreEdges } from '../../ui/index.ts';
import { arrowScroll } from '../../ui/strip.ts';
import type { AdminNavGroup } from '../logic/nav.ts';

const props = defineProps<{ groups: readonly AdminNavGroup[] }>();
const list = ref<HTMLElement | null>(null);
const edges = useMoreEdges(list);

/** Whether a group shows its sections: it is open and has more than one. */
const opened = (group: AdminNavGroup): boolean => group.active && group.entries.length > 1;

function reveal(): void {
  void nextTick(() => { list.value?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); });
}
onMounted(reveal);
watch(() => props.groups.flatMap((g) => g.entries).find((e) => e.active)?.id, reveal);

/** An edge arrow: page the strip towards its start (-1) or end (1). */
function page(direction: -1 | 1): void {
  const el = list.value;
  if (el === null) { return; }
  const left = arrowScroll(direction, el);
  if (typeof el.scrollTo === 'function') { el.scrollTo({ left, behavior: 'smooth' }); } else { el.scrollLeft = left; }
}
</script>

<template>
  <nav class="admin-nav" aria-label="Admin">
    <ul ref="list" class="strip edge-fade" :data-more="edges">
      <li v-for="group in groups" :key="group.id" :class="{ cluster: opened(group) }" :data-group="group.id">
        <template v-if="opened(group)">
          <RouterLink
            v-for="(entry, at) in group.entries" :key="entry.id" :to="entry.to" class="link" :class="{ active: entry.active }"
            :aria-current="entry.active ? 'page' : undefined" :data-testid="`admin-nav-${entry.id}`"
          >
            <UiIcon v-if="at === 0" :name="group.icon" :size="16" />
            <span>{{ entry.label }}</span>
            <span v-if="entry.tag" class="tag">{{ entry.tag }}</span>
            <span v-if="entry.count > 0" class="count" :aria-label="`${entry.count} waiting`">{{ countLabel(entry.count) }}</span>
          </RouterLink>
        </template>
        <RouterLink
          v-else :to="group.to" class="link" :class="{ active: group.active }" :aria-current="group.active ? 'page' : undefined"
          :data-testid="group.entries.length === 1 ? `admin-nav-${group.entries[0]?.id}` : `admin-nav-group-${group.id}`"
        >
          <UiIcon :name="group.icon" :size="16" />
          <span>{{ group.entries.length === 1 ? group.entries[0]?.label : group.label }}</span>
          <span v-if="group.entries.length === 1 && group.entries[0]?.tag" class="tag">{{ group.entries[0]?.tag }}</span>
          <span v-if="group.count > 0" class="count" :aria-label="`${group.count} waiting`">{{ countLabel(group.count) }}</span>
        </RouterLink>
      </li>
    </ul>
    <!-- swiping and the keyboard reach every link, so the arrows stay out of the tab order; they float over the strip's
         faded end on purpose (data-layer) -->
    <button v-if="edges === 'start' || edges === 'both'" type="button" class="arrow start" data-layer tabindex="-1" aria-label="Scroll the admin sections back" data-testid="admin-nav-back" @click="page(-1)">
      <UiIcon name="chevron-left" :size="16" />
    </button>
    <button v-if="edges === 'end' || edges === 'both'" type="button" class="arrow end" data-layer tabindex="-1" aria-label="Scroll the admin sections on" data-testid="admin-nav-on" @click="page(1)">
      <UiIcon name="chevron-right" :size="16" />
    </button>
  </nav>
</template>

<style scoped>
.admin-nav { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; gap: var(--space-1); min-width: 0; border-bottom: 1px solid var(--border); background: var(--bg); }
.strip {
  flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: var(--space-1); margin: 0; padding: var(--space-2) var(--space-5); list-style: none;
  overflow-x: auto; scrollbar-width: none; scroll-padding-inline: var(--space-5); scroll-snap-type: x mandatory;
}
.strip::-webkit-scrollbar { display: none; }
.arrow {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 1px solid var(--border);
  border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim); box-shadow: var(--shadow-sm);
  animation: ui-fade-in var(--fast) var(--ease);
}
.arrow.start { order: -1; margin-left: var(--space-1); }
.arrow.end { order: 1; margin-right: var(--space-1); }
.arrow:hover { color: var(--text); background: var(--surface-2); }
.cluster { display: flex; flex: none; gap: 2px; padding: 0 2px; border-radius: var(--radius-full); background: var(--surface-2); }
.link {
  display: inline-flex; scroll-snap-align: start; align-items: center; gap: var(--space-2); height: var(--control-sm); padding: 0 var(--space-3); border-radius: var(--radius-full);
  color: var(--text-dim); font-size: var(--text-sm); font-weight: var(--weight-medium); white-space: nowrap; text-decoration: none;
  transition: background-color var(--fast) var(--ease), color var(--fast) var(--ease);
}
.cluster .link { height: calc(var(--control-sm) - 4px); }
.link:hover { background: var(--surface-2); color: var(--text); text-decoration: none; }
.cluster .link:hover { background: var(--surface); }
.link.active { background: var(--accent-soft); color: var(--text); }
.link.active :deep(.ui-icon) { color: var(--accent); }
.cluster .link :deep(.ui-icon) { color: var(--accent); }
.link:focus-visible { outline: none; box-shadow: var(--ring); }
.count { min-width: 18px; padding: 0 5px; border-radius: var(--radius-full); background: var(--accent); color: var(--on-accent); font-size: 11px; font-weight: var(--weight-strong); line-height: 18px; text-align: center; }
/* a locked page fnloom Pro adds: a quiet word, not a call to act */
.tag { padding: 0 6px; border: 1px solid var(--border-strong); border-radius: var(--radius-full); color: var(--text-dim); font-size: 10px; font-weight: var(--weight-medium); line-height: 16px; }
@media (max-width: 759.98px) { .strip { padding-inline: var(--space-4); } }
</style>
