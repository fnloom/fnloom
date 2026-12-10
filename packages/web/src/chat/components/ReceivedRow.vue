<script setup lang="ts">
/**
 * A message another chat's agent sent here (`hub/chat_send`, `ChatMessage.received`): one quiet row, "Received message
 * from <chat>", with the sending chat as a link, that opens to the message's text. It starts collapsed, or as the
 * person last left such rows (the chat view's `received` card kind); toggling one remembers the choice.
 */
import type { ChatMessage } from '@fnloom/core';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../app/routes.ts';
import { UiIcon, fullTime, relativeTime } from '../../ui/index.ts';
import { messageText } from '../logic/thread.ts';

const props = withDefaults(defineProps<{ message: ChatMessage; now: number; collapsed: boolean; flash?: boolean }>(), { flash: false });
const emit = defineEmits<{ toggle: [collapsed: boolean] }>();

const from = computed(() => props.message.received);
/** What the sender is, in a word, when it isn't a plain chat. */
const kind = computed(() => (from.value?.kind === 'subagent' ? 'subagent' : from.value?.kind === 'agent' ? 'agent' : undefined));
const text = computed(() => messageText(props.message.parts));
const bodyId = computed(() => `received-${props.message.id}`);
</script>

<template>
  <div
    :id="`m-${message.id}`" class="received" :class="{ open: !collapsed, flash }" data-testid="received-row" :data-message="message.id"
    :data-collapsed="collapsed ? 'true' : 'false'" tabindex="-1"
  >
    <div class="line">
      <button
        type="button" class="toggle" :aria-expanded="collapsed ? 'false' : 'true'" :aria-controls="bodyId" data-testid="received-toggle"
        :aria-label="`${collapsed ? 'Show' : 'Hide'} the message from ${from?.name ?? 'another chat'}`" @click="emit('toggle', !collapsed)"
      >
        <UiIcon :name="collapsed ? 'chevron-right' : 'chevron-down'" :size="14" />
        <UiIcon class="mail" name="mail-open" :size="14" />
        <span class="words">Received message from</span>
      </button>
      <RouterLink v-if="from?.key" class="from" :to="links.session(from.key)" :title="`Open ${from.name}`" data-testid="received-from">{{ from.name }}</RouterLink>
      <span v-else class="from plain" data-testid="received-from">{{ from?.name ?? 'another chat' }}</span>
      <span v-if="kind" class="kind">{{ kind }}</span>
      <time v-if="message.createdAt > 0" class="time" :datetime="new Date(message.createdAt).toISOString()" :title="fullTime(message.createdAt)">{{ relativeTime(message.createdAt, now) }}</time>
    </div>
    <p v-if="!collapsed" :id="bodyId" class="body" data-testid="received-body">{{ text }}</p>
  </div>
</template>

<style scoped>
.received { display: grid; gap: var(--space-1); width: fit-content; max-width: min(72ch, 100%); margin: 0 auto 0 0; padding: var(--space-1) var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-1); color: var(--text-dim); font-size: var(--text-sm); animation: ui-fade-in var(--medium) var(--ease); }
.received.open { width: 100%; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); min-width: 0; }
.toggle { display: inline-flex; align-items: center; gap: var(--space-1); min-height: 32px; padding: 0 var(--space-1); border: 0; border-radius: var(--radius-sm); background: transparent; color: inherit; font: inherit; cursor: pointer; }
.toggle:hover { color: var(--text); background: var(--surface-2); }
.toggle:focus-visible { outline: none; box-shadow: var(--ring); }
.mail { color: var(--accent); }
.from { min-width: 0; color: var(--accent); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.from.plain { color: var(--text); }
.kind { padding: 0 var(--space-2); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text-faint); font-size: var(--text-xs); }
.time { color: var(--text-faint); font-size: var(--text-xs); }
.body { margin: 0; padding: var(--space-1) var(--space-2) var(--space-2) calc(var(--space-2) + 28px); color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; }
.received:focus { outline: none; }
.flash { animation: ui-flash 1.6s var(--ease); }
</style>
