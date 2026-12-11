<script setup lang="ts">
/**
 * One section of the chat settings panel that toggles open and closed: its heading as a button with a chevron, and
 * while closed, one quiet line saying what is in it. Whether it is open is the caller's (remembered for the person).
 */
import { UiIcon } from '../../ui/index.ts';

defineProps<{ id: string; label: string; about: string }>();
const open = defineModel<boolean>('open', { required: true });
</script>

<template>
  <section class="settings-section" :class="{ open }" :data-testid="`settings-section-${id}`" :data-open="open ? 'true' : 'false'">
    <button
      :id="`settings-head-${id}`" type="button" class="head touch-target" :aria-expanded="open ? 'true' : 'false'" :aria-controls="`settings-body-${id}`"
      :data-testid="`settings-toggle-${id}`" @click="open = !open"
    >
      <UiIcon class="chevron" :name="open ? 'chevron-down' : 'chevron-right'" :size="16" />
      <span class="text">
        <span class="label">{{ label }}</span>
        <span v-if="!open" class="about">{{ about }}</span>
      </span>
    </button>
    <div v-if="open" :id="`settings-body-${id}`" class="body" role="region" :aria-labelledby="`settings-head-${id}`">
      <slot />
    </div>
  </section>
</template>

<style scoped>
.settings-section { display: grid; min-width: 0; border-bottom: 1px solid var(--border); }
.head {
  display: flex; align-items: center; gap: var(--space-2); width: 100%; min-height: 48px; padding: var(--space-2) 0; border: 0; background: transparent;
  color: var(--text); text-align: left;
}
.head:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-sm); }
.chevron { flex: none; color: var(--text-faint); }
.text { display: grid; min-width: 0; }
.label { font-size: var(--text-sm); font-weight: var(--weight-strong); }
.about { color: var(--text-faint); font-size: var(--text-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.body { display: grid; gap: var(--space-5); min-width: 0; padding: var(--space-1) 0 var(--space-5); }
</style>
