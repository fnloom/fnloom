<script setup lang="ts" generic="V extends string">
/**
 * Tabs (`v-model` is the chosen tab's value). The tab list is a `UiScrollStrip`: it scrolls sideways when it doesn't
 * fit, by touch, by a mouse wheel and by arrow buttons beside it at an end with more beyond it, stopping on whole tabs,
 * and keeps the chosen tab in view. `look` is `underline` (tabs over a rule, for sections inside a page or panel) or
 * `pills` (the admin nav's rounded pills, for a page's own sections, as Settings has).
 * Arrow keys, Home and End move between tabs. The default slot renders the chosen panel and gets its value. Binding
 * `v-model` to the URL is the page's job, so a refresh returns to the same tab.
 */
import { useId } from 'vue';
import UiIcon from './UiIcon.vue';
import UiScrollStrip from './UiScrollStrip.vue';
import { countLabel } from './format.ts';
import { roveFocus } from './keys.ts';
import type { TabItem } from './types.ts';

const props = withDefaults(defineProps<{ tabs: readonly TabItem<V>[]; label: string; look?: 'underline' | 'pills' }>(), { look: 'underline' });
const model = defineModel<V>({ required: true });
const id = useId();

function choose(at: number): void {
  const tab = props.tabs[at];
  if (tab) { model.value = tab.value; }
}

const slots = defineSlots<{ default?: (props: { value: V }) => unknown }>();
</script>

<template>
  <div class="ui-tabs" :class="`look-${look}`">
    <UiScrollStrip
      noun="tabs" testid="tabs" :active="model" :count="tabs.length" :arrows="look === 'pills' ? 'round' : 'square'"
      role="tablist" :aria-label="label" data-roving
    >
      <button
        v-for="(tab, index) in tabs" :id="`${id}-tab-${tab.value}`" :key="tab.value" type="button" role="tab" class="tab" :class="{ 'ui-pill': look === 'pills' }"
        :aria-selected="model === tab.value ? 'true' : 'false'" :aria-controls="`${id}-panel`" :tabindex="model === tab.value ? 0 : -1" :data-testid="`tab-${tab.value}`"
        @click="model = tab.value" @keydown="roveFocus($event, index, '[role=tab]', 'horizontal', choose)"
      >
        <UiIcon v-if="tab.icon" :name="tab.icon" :size="16" />
        <span>{{ tab.label }}</span>
        <span v-if="tab.count !== undefined && tab.count > 0" class="count">{{ countLabel(tab.count) }}</span>
      </button>
    </UiScrollStrip>
    <div v-if="slots.default" :id="`${id}-panel`" class="panel" role="tabpanel" :aria-labelledby="`${id}-tab-${model}`" tabindex="0">
      <Transition name="ui-tab" mode="out-in">
        <div :key="model"><slot :value="model" /></div>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
.ui-tabs { display: grid; gap: var(--space-4); min-width: 0; }
/* underlined tabs sit on a rule; pills need no rule, and room around them for the focus ring */
.look-underline .ui-scroll-strip { --strip-pad-y: 0px; border-bottom: 1px solid var(--border); }
.look-pills .ui-scroll-strip { --strip-pad-y: var(--space-1); margin-block: calc(var(--space-1) * -1); }
.look-underline .tab {
  position: relative; scroll-snap-align: start; display: inline-flex; align-items: center; gap: var(--space-2); flex: none; height: var(--control); padding: 0 var(--space-3);
  border: 0; background: transparent; color: var(--text-dim); font-weight: var(--weight-medium); white-space: nowrap;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0; transition: color var(--fast) var(--ease);
}
.look-underline .tab::after {
  content: ''; position: absolute; left: var(--space-2); right: var(--space-2); bottom: -1px; height: 2px; border-radius: 2px;
  background: var(--accent); transform: scaleX(0); transition: transform var(--medium) var(--ease);
}
.look-underline .tab:hover { color: var(--text); }
.look-underline .tab[aria-selected='true'] { color: var(--text); }
.look-underline .tab[aria-selected='true']::after { transform: scaleX(1); }
.look-underline .tab:focus-visible { outline: none; box-shadow: inset var(--ring); }
.count { min-width: 20px; padding: 0 6px; border-radius: var(--radius-full); background: var(--surface-3); color: var(--text-dim); font-size: var(--text-xs); line-height: 20px; text-align: center; }
.panel { min-width: 0; }
.panel:focus-visible { outline: none; }
.ui-tab-enter-active, .ui-tab-leave-active { transition: opacity var(--fast) var(--ease), transform var(--fast) var(--ease); }
.ui-tab-enter-from { opacity: 0; transform: translateY(4px); }
.ui-tab-leave-to { opacity: 0; }
</style>
