<script setup lang="ts">
/**
 * A colour for the tasks config: a swatch that opens the system's colour picker, showing the built-in colour (`fallback`)
 * until one is chosen, and × to go back to it (`v-model` is the hex colour, or undefined for the default). The ×’s room
 * is kept while the default shows, so swatches, icons and names line up across rows whether or not a colour is chosen.
 */
import { useConfigParts } from '@fnloom/sdk/client-ui/state';

const props = defineProps<{ label: string; fallback: string; testid?: string }>();
const color = defineModel<string | undefined>({ required: true });
const { Icon } = useConfigParts();
/** The picker takes `#rrggbb`: a short `#rgb` is spread out, an alpha dropped. */
const six = (hex: string) => (hex.length === 4 ? `#${hex.slice(1).replace(/[0-9a-f]/giu, (c) => c + c)}` : hex.slice(0, 7));
const picked = (event: Event) => { if (event.target instanceof HTMLInputElement) { color.value = event.target.value; } };
</script>

<template>
  <span class="color-field" :data-testid="testid">
    <label class="swatch" :style="{ background: color ?? props.fallback }" :class="{ custom: color !== undefined }" :title="color === undefined ? `${label}: the default colour` : `${label}: ${color}`">
      <input type="color" class="picker" :value="six(color ?? props.fallback)" :aria-label="`${label} colour`" @change="picked">
    </label>
    <button v-if="color !== undefined" type="button" class="reset" :aria-label="`${label}: back to the default colour`" title="Back to the default colour" @click="color = undefined"><component :is="Icon" name="x" :size="12" /></button>
    <span v-else class="reset" aria-hidden="true" />
  </span>
</template>

<style scoped>
.color-field { display: inline-flex; align-items: center; gap: 2px; }
.swatch { position: relative; display: inline-block; width: 26px; height: 26px; border-radius: var(--radius-sm); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text) 18%, transparent); cursor: pointer; }
.swatch:not(.custom)::after { content: ''; position: absolute; inset: 8px; border-radius: 50%; background: color-mix(in srgb, var(--surface) 70%, transparent); }
.swatch:focus-within { box-shadow: var(--ring); }
.picker { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.reset { display: inline-grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text-dim); cursor: pointer; }
.reset:is(span) { cursor: default; }
.reset:is(button):hover { background: var(--surface-2); color: var(--text); }
</style>
