<script setup lang="ts">
/**
 * The connection banner: a small chip floating over the top of the page (it never moves the layout), saying the hub is
 * offline, back, or that the connection keeps dropping. A tap on it or its X closes it for this outage; "Back online"
 * fades by itself. What shows when is the connection store's (`ConnectionStore.shown`).
 */
import { computed } from 'vue';
import UiIcon from '../ui/UiIcon.vue';
import type { IconName } from '../ui/icons.ts';
import type { ConnectionState } from '../state/connection.ts';

const props = defineProps<{ state: ConnectionState }>();
const emit = defineEmits<{ dismiss: [] }>();

const LOOK: Record<Exclude<ConnectionState, 'online'>, { readonly text: string; readonly icon: IconName; readonly tone: 'warn' | 'ok' }> = {
  offline: { text: 'Offline. Reconnecting…', icon: 'offline', tone: 'warn' },
  back: { text: 'Back online', icon: 'success', tone: 'ok' },
  unstable: { text: 'Connection unstable', icon: 'offline', tone: 'warn' },
};
const look = computed(() => (props.state === 'online' ? undefined : LOOK[props.state]));
</script>

<template>
  <div class="anchor" aria-live="polite">
    <Transition name="fade">
      <div
        v-if="look" class="chip" :class="`tone-${look.tone}`" :role="look.tone === 'warn' ? 'alert' : 'status'" data-testid="connection-banner" :data-state="state"
        title="Tap to close" @click="emit('dismiss')"
      >
        <UiIcon :name="look.icon" :size="14" class="icon" />
        <span class="text">{{ look.text }}</span>
        <button type="button" class="close" aria-label="Close" data-testid="connection-dismiss" @click.stop="emit('dismiss')">
          <UiIcon name="x" :size="14" />
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* out of the flow, just under a page header (the bar height), so the page never moves and the header stays clear; only the chip takes taps */
.anchor {
  position: absolute; z-index: var(--z-sticky); top: calc(var(--topbar) + var(--space-2)); left: 0; right: 0; display: flex; justify-content: center;
  pointer-events: none; padding: 0 var(--space-3);
}
.chip {
  display: inline-flex; align-items: center; gap: var(--space-2); max-width: 100%; padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
  background: var(--surface); border: 1px solid var(--border); border-radius: 999px; box-shadow: var(--shadow);
  color: var(--text); font-size: var(--text-xs); pointer-events: auto; cursor: pointer;
}
.tone-warn .icon { color: var(--warn); }
.tone-ok .icon { color: var(--ok); }
.text { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.close {
  display: inline-grid; place-items: center; width: 24px; height: 24px; flex: none; border: 0; border-radius: 999px; background: transparent;
  color: var(--text-dim); cursor: pointer;
}
.close:hover { background: var(--surface-2); color: var(--text); }
.close:focus-visible { outline: none; box-shadow: var(--ring); }
.fade-enter-active, .fade-leave-active { transition: opacity var(--slow) var(--ease), transform var(--slow) var(--ease); }
.fade-enter-from, .fade-leave-to { opacity: 0; transform: translateY(-4px); }
@media (prefers-reduced-motion: reduce) { .fade-enter-active, .fade-leave-active { transition: none; } }
</style>
