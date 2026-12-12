<script setup lang="ts">
/**
 * A task's state as a badge in its configured colour, icon and name (`styleOf`), with its sub-status beside it (a
 * sub-status its state no longer lists is muted and says so), "Blocked" or "Ready" beside an open task, and a mark on
 * the critical path, each marker in its configured colour.
 */
import type { TaskState } from '../../shared/index.ts';
import { useTasks } from '../context.ts';

const props = defineProps<{ state: TaskState; blocked?: boolean | undefined; ready?: boolean | undefined; critical?: boolean | undefined; hideState?: boolean; subStatus?: string | undefined; unlisted?: boolean | undefined }>();
const { host, setup } = useTasks();
const { Icon } = host.components;
const look = (kind: 'state' | 'marker' | 'subStatus', key: string) => setup.look(kind, key, kind === 'subStatus' ? props.state : undefined);
const tint = (color: string) => ({ '--tint': color });
</script>

<template>
  <span class="state-badges">
    <span v-if="!hideState" class="pill" :style="tint(look('state', state).color)" data-testid="badge-state">
      <component :is="Icon" v-if="look('state', state).icon" :name="look('state', state).icon" :size="12" />{{ look('state', state).label }}
    </span>
    <span v-if="subStatus" class="pill sub" :class="{ unlisted }" :style="tint(look('subStatus', subStatus).color)" :title="unlisted ? `“${subStatus}” is no longer listed for ${look('state', state).label.toLowerCase()} tasks` : undefined" data-testid="badge-sub-status">
      {{ subStatus }}<span v-if="unlisted" class="mark">no longer listed</span>
    </span>
    <span v-if="blocked && state !== 'done' && state !== 'cancelled'" class="pill" :style="tint(look('marker', 'blocked').color)" data-testid="badge-blocked">Blocked</span>
    <span v-else-if="ready && state === 'open'" class="pill" style="--tint: var(--ok)" data-testid="badge-ready">Ready</span>
    <span v-if="critical" class="pill" :style="tint(look('marker', 'critical').color)" data-testid="badge-critical">Critical</span>
  </span>
</template>

<style scoped>
.state-badges { display: inline-flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; min-width: 0; }
.pill { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 1px 8px; border-radius: var(--radius-full); background: color-mix(in srgb, var(--tint) 16%, transparent); color: color-mix(in srgb, var(--tint) 72%, var(--text)); font-size: var(--text-xs); font-weight: var(--weight-medium); line-height: 1.6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pill.sub { background: none; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tint) 45%, transparent); }
.pill.unlisted { color: var(--text-faint); box-shadow: inset 0 0 0 1px var(--border); font-style: italic; }
.mark { margin-inline-start: 4px; font-style: normal; font-weight: var(--weight-normal, 400); opacity: 0.8; }
.mark::before { content: '· '; }
</style>
