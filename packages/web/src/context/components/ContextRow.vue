<script setup lang="ts">
/**
 * One context item in the list: its origin's mark, its title (else its description; never its key) with its
 * description under a title, and badges for what sets it apart (its `/command`, the agents it is always given to, who
 * may see it when not everyone, the choices it offers, stale or forgotten), with its size and when it last changed.
 * `detailed` (a system's admin page) also says where it was declared (its contract or while running), its version and
 * who sees it, on every row, and leaves its origin's mark (every row there is the system's) and saying it is off to the
 * switch beside it. What every row of the list shares (`shared`: all off with their system's context, all added while
 * running, one origin) is said once above the list, not on the row. The key is never shown. The whole row is a link to
 * the item's page. A row the list's search found (`found`) says which index found it (a "matched by" badge: words,
 * meaning or both), its fit (or rank), and the heading section that matched.
 *
 * Context as questions: an item's question (when it has one) sits above its title; an item not in plain use has a
 * status badge (its reason on hover, and on its own line under the title, so a phone shows it without a hover); and
 * markers say it may be a duplicate, contradicts another item, has metadata out of date, or was split. `modified`
 * (the list sorted by last modified) shows when its text last changed instead of when its record did.
 */
import { contextOff, lastModifiedOf, type ContextListItem, type SearchFound } from '@fnloom/core';
import { computed } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import { fullTime, relativeTime, UiBadge, UiIcon } from '../../ui/index.ts';
import { AUDIENCE_WORDS, contextLabel, DECLARED_WORDS, foundView, NOTHING_SHARED, ORIGIN_WORDS, originOf, sizeText, STATUS_WORDS, type ContextShared } from '../logic/context.ts';
import { markersOf, STATUS_TONES, statusTitle } from '../logic/review.ts';

const props = withDefaults(defineProps<{ record: ContextListItem; to: RouteLocationRaw; now: number; detailed?: boolean; shared?: ContextShared; found?: SearchFound | undefined; modified?: boolean }>(), { detailed: false, shared: () => NOTHING_SHARED, found: undefined, modified: false });
/** How the list's search found it, in words; nothing when the list wasn't searched. */
const seen = computed(() => foundView(props.found));
const label = computed(() => contextLabel(props.record.decl));
/** The description, under a title; a row without a title already reads as its description. */
const description = computed(() => (props.record.decl.title === undefined ? '' : props.record.decl.description));
const choices = computed(() => props.record.decl.choices?.length ?? 0);
const origin = computed(() => ORIGIN_WORDS[originOf(props.record)]);
const command = computed(() => props.record.decl.command?.name);
/** Where it was declared, on a system's page: its contract unless it says it was added while running. */
const declared = computed(() => DECLARED_WORDS[props.record.declaredBy ?? 'contract']);
/** Who sees it: on a system's page always said, elsewhere only when not everyone. */
/** Off by itself (a remembered item a person forgot reads as forgotten) or with all its system's context. */
const off = computed(() => contextOff(props.record));
const offWord = computed(() => (props.record.status === 'hidden' ? (originOf(props.record) === 'memory' ? 'Forgotten' : 'Hidden') : props.record.systemOff === true ? 'System context off' : props.record.groupOff === true ? 'Group off' : STATUS_WORDS[props.record.status]));
const seenBy = computed(() => (props.detailed || props.record.decl.visible !== 'both' ? `Seen by ${AUDIENCE_WORDS[props.record.decl.visible].toLowerCase()}` : ''));
const question = computed(() => props.record.decl.question);
const markers = computed(() => markersOf(props.record));
/** A status other than active gets a badge in its tone, with its reason; a system's switch-off keeps its plain "off" badge. */
const statusBadge = computed(() => props.record.status !== 'active');
const reason = computed(() => (props.record.status === 'active' ? undefined : props.record.statusReason));
/** The time the row shows: when its text last changed (sorted by that), else when its record did. */
const shownAt = computed(() => (props.modified ? lastModifiedOf(props.record) : props.record.updatedAt));
</script>

<template>
  <RouterLink class="row" :class="{ off, detailed }" :to="to" :data-context="record.name" data-testid="context-row">
    <span v-if="!detailed" class="mark" :data-origin="originOf(record)" aria-hidden="true"><UiIcon :name="origin.icon" :size="16" /></span>
    <span class="main">
      <span v-if="question !== undefined" class="question" data-testid="context-question">{{ question }}</span>
      <span class="top">
        <span class="name">{{ label }}</span>
        <UiBadge v-if="command !== undefined">/{{ command }}</UiBadge>
        <UiBadge v-if="record.decl.inject" tone="accent">Injected</UiBadge>
        <UiBadge v-if="seenBy !== ''" data-testid="context-seen-by">{{ seenBy }}</UiBadge>
        <UiBadge v-if="choices > 0">{{ choices }} {{ choices === 1 ? 'choice' : 'choices' }}</UiBadge>
        <UiBadge v-if="!detailed && record.declaredBy === 'runtime' && !shared.runtime" tone="accent" :title="record.version === undefined ? undefined : `Version ${record.version.slice(0, 8)}`" data-testid="context-runtime">Added while running</UiBadge>
        <UiBadge v-if="record.stale" tone="warn">Stale</UiBadge>
        <span v-if="statusBadge && !detailed" class="badge" :title="statusTitle(record)" data-testid="context-status" :data-status="record.status"><UiBadge :tone="STATUS_TONES[record.status]">{{ offWord }}</UiBadge></span>
        <UiBadge v-else-if="off && !detailed && !(shared.systemOff && record.status === 'active')" data-testid="context-off">{{ offWord }}</UiBadge>
        <span v-for="marker in markers" :key="marker.key" class="badge" :title="marker.title" data-testid="context-marker" :data-marker="marker.key"><UiBadge :tone="marker.tone"><UiIcon :name="marker.icon" :size="12" />{{ marker.label }}</UiBadge></span>
        <UiBadge v-if="seen.matched !== undefined" :tone="seen.matched.tone" :title="seen.matched.title" data-testid="context-matched">{{ seen.matched.label }}</UiBadge>
      </span>
      <span v-if="description !== ''" class="description">{{ description }}</span>
      <span v-if="reason !== undefined && !detailed" class="reason" data-testid="context-reason">{{ reason }}</span>
      <span v-if="seen.section !== undefined" class="section" data-testid="context-section"><UiIcon name="hash" :size="12" />{{ seen.section }}</span>
    </span>
    <span class="side">
      <span v-if="detailed" class="origin" data-testid="context-declared">{{ declared }}<code v-if="record.version !== undefined" class="version" :title="`Version ${record.version}`">{{ record.version.slice(0, 8) }}</code></span>
      <span v-else-if="shared.origin === undefined" class="origin">{{ origin.short }}</span>
      <span class="facts">
        <span v-if="seen.measure !== undefined" class="measure" data-testid="context-measure">{{ seen.measure }}</span>
        <span v-if="sizeText(record) !== undefined" class="tokens">{{ sizeText(record) }}</span>
        <time class="when" :datetime="new Date(shownAt).toISOString()" :title="`${modified ? 'Last modified' : 'Updated'} ${fullTime(shownAt)}`" data-testid="context-when">{{ relativeTime(shownAt, now) }}</time>
      </span>
    </span>
  </RouterLink>
</template>

<style scoped>
.row {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: var(--space-2) var(--space-3);
  padding: var(--space-3) var(--space-4); color: var(--text); text-decoration: none; transition: background var(--fast) var(--ease);
}
.row:hover { background: var(--surface-2); text-decoration: none; }
.row:focus-visible { outline: none; box-shadow: inset var(--ring); }
.off .name, .off .description { color: var(--text-faint); }
.mark { display: grid; place-items: center; width: 32px; height: 32px; border-radius: var(--radius); background: var(--surface-2); color: var(--text-dim); }
.mark[data-origin='memory'] { background: var(--accent-soft); color: var(--accent); }
.main { display: grid; gap: 2px; min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); min-width: 0; }
.name { font-size: var(--text-sm); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.question { color: var(--accent); font-size: var(--text-xs); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.reason { color: var(--text-dim); font-size: var(--text-xs); font-style: italic; overflow-wrap: anywhere; }
.badge { display: inline-flex; max-width: 100%; }
.description { color: var(--text-dim); font-size: var(--text-sm); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.side { display: grid; justify-items: end; gap: 2px; color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; }
.origin { color: var(--text-dim); }
.section { display: inline-flex; align-items: center; gap: var(--space-1); min-width: 0; color: var(--accent); font-size: var(--text-xs); overflow-wrap: anywhere; }
.measure { color: var(--text-dim); font-variant-numeric: tabular-nums; }
.version { margin-left: var(--space-2); color: var(--text-faint); font-size: var(--text-xs); }
/* size and time share one line, so every row with a one-line title is the same height */
.facts { display: flex; gap: var(--space-2); }
.facts > * + *::before { content: '·'; margin-right: var(--space-2); }
.row.detailed { grid-template-columns: minmax(0, 1fr) auto; }
@media (max-width: 559.98px) {
  .row { grid-template-columns: auto minmax(0, 1fr); align-items: start; }
  .row.detailed { grid-template-columns: minmax(0, 1fr); }
  .side { grid-column: -2; display: flex; flex-wrap: wrap; justify-items: start; gap: var(--space-2); }
}
</style>
