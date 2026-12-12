<script setup lang="ts">
/**
 * The ready-made MCPs connected systems offer (`hub/mcp-presets`), on Admin › Hub MCP: each with its words, the system
 * offering it, the route it gets and how much it includes, and a "Make" button that makes an MCP from it in one click
 * (its route, or the first free one after it when taken, is the parent's to pick).
 */
import { computed } from 'vue';
import { UiBadge, UiButton, UiIcon } from '../../ui/index.ts';
import { ICONS, type IconName } from '../../ui/icons.ts';
import { freeSlug, selectorSize, TOOL_MODE_WORDS, type McpPresetView } from '../logic/mcps.ts';

const props = withDefaults(defineProps<{
  presets: readonly McpPresetView[];
  /** The routes taken now, so each row says which one its MCP would get. */
  taken?: readonly string[];
  /** The preset being made now (`system/name`), '' when none. */
  making?: string;
  /** Nothing can be made (no person to run it as yet). */
  disabled?: boolean;
}>(), { taken: () => [], making: '', disabled: false });
const emit = defineEmits<{ make: [preset: McpPresetView] }>();

const keyOf = (preset: McpPresetView): string => `${preset.system}/${preset.name}`;
const isIcon = (name: string | undefined): name is IconName => name !== undefined && name in ICONS;
const iconOf = (name: string | undefined): IconName => (isIcon(name) ? name : 'link');
const rows = computed(() => props.presets.map((preset) => ({ preset, key: keyOf(preset), route: freeSlug(preset.mcp.slug, props.taken) })));
</script>

<template>
  <section v-if="presets.length > 0" class="presets" aria-labelledby="mcp-presets-title" data-testid="mcp-presets">
    <h2 id="mcp-presets-title" class="section-title">Ready-made</h2>
    <p class="about">Tool selections the systems offer for MCP clients. Make one, then give it to a client with its secret.</p>
    <ul class="list">
      <li v-for="row in rows" :key="row.key" class="preset" :data-preset="row.key">
        <span class="mark" aria-hidden="true"><UiIcon :name="iconOf(row.preset.icon)" :size="16" /></span>
        <span class="main">
          <span class="top">
            <span class="name">{{ row.preset.label }}</span>
            <UiBadge>{{ TOOL_MODE_WORDS[row.preset.mcp.toolMode].label }}</UiBadge>
          </span>
          <span v-if="row.preset.description" class="description">{{ row.preset.description }}</span>
          <span class="detail">
            From the {{ row.preset.system }} system · <code data-testid="mcp-preset-route">/mcp/{{ row.route }}</code> ·
            {{ selectorSize(row.preset.mcp.rules.include) }} included · {{ selectorSize(row.preset.mcp.rules.exclude) }} excluded
          </span>
        </span>
        <UiButton
          class="make" icon="plus" :loading="making === row.key" :disabled="disabled || (making !== '' && making !== row.key)"
          :aria-label="`Make the ${row.preset.label} MCP`" data-testid="mcp-preset-make" @click="emit('make', row.preset)"
        >
          Make
        </UiButton>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.presets { display: grid; gap: var(--space-2); }
.section-title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.about { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.list { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-sm); list-style: none; overflow: hidden; }
.preset { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: var(--space-3) var(--space-4); padding: var(--space-3) var(--space-4); }
.preset + .preset { border-top: 1px solid var(--border); }
.mark { display: grid; place-items: center; width: 32px; height: 32px; border-radius: var(--radius); background: var(--surface-2); color: var(--text-dim); }
.main { display: grid; gap: 2px; min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
.name { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.description { color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.detail { color: var(--text-faint); font-size: var(--text-xs); overflow-wrap: anywhere; }
@media (max-width: 559.98px) {
  .preset { grid-template-columns: auto minmax(0, 1fr); }
  .make { grid-column: 2; justify-self: start; }
}
</style>
