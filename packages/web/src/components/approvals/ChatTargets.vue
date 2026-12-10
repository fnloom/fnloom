<script setup lang="ts">
/**
 * The chats a message would go to (`hub/chat_send`'s card, the preview's `chats` part): each with its kind, status,
 * whether it is archived, when it was last active ("updated 3 h ago") and what sending would do there (join its running
 * turn, start a new turn, resume a stopped subagent). With `pickable` each chat that can take it has a tick, ticked to
 * start unless the hub says why not (`unticked`: archived, or idle longer than the hub's setting; the reason shows), and
 * the ticked keys are emitted (undefined while none is ticked, so Send waits); a chat that can't take it shows why, with
 * no tick. Without `pickable` (a page that only shows the card) it is the list alone.
 */
import type { ChatDelivery, ChatSendTarget } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { UiBadge } from '../../ui/index.ts';

const props = withDefaults(defineProps<{ chats: readonly ChatSendTarget[]; pickable?: boolean; ident?: string }>(), { pickable: false, ident: '' });
const emit = defineEmits<{ change: [value: string[] | undefined] }>();

/** What sending does in a chat, in words. */
const DELIVERY: Record<ChatDelivery, string> = {
  joined: 'Joins the turn it is running',
  started: 'Starts a new turn (paid)',
  resumed: 'Resumes the stopped subagent (paid)',
};

const sendable = computed(() => props.chats.filter((one) => one.cantSend === undefined));
const picked = ref<Set<string>>(new Set());

function start(): void {
  picked.value = new Set(sendable.value.filter((one) => one.unticked === undefined).map((one) => one.key));
  tell();
}
function tell(): void {
  // in the order the agent named them
  const keys = sendable.value.map((one) => one.key).filter((key) => picked.value.has(key));
  emit('change', keys.length === 0 ? undefined : keys);
}
function toggle(key: string, on: boolean): void {
  const next = new Set(picked.value);
  if (on) { next.add(key); } else { next.delete(key); }
  picked.value = next;
  tell();
}

watch(() => [props.ident, props.chats], start);
// the first ticks are set now, and told once the card listens (an emit while it is set up can be missed)
picked.value = new Set(sendable.value.filter((one) => one.unticked === undefined).map((one) => one.key));
onMounted(tell);
const count = computed(() => picked.value.size);
</script>

<template>
  <section class="targets" data-testid="chat-targets">
    <h4 class="heading">
      <span>{{ pickable ? 'Send to' : 'Chats' }}</span>
      <span v-if="pickable && sendable.length > 1" class="count" data-testid="chat-targets-count">{{ count }} of {{ sendable.length }} ticked</span>
    </h4>
    <ul class="rows">
      <li v-for="chat in chats" :key="chat.key" class="row" :class="{ off: chat.cantSend !== undefined, archived: chat.archived }" :data-key="chat.key" data-testid="chat-target">
        <input
          v-if="pickable && chat.cantSend === undefined" :id="`pick-${ident}-${chat.key}`" type="checkbox" class="tick" :checked="picked.has(chat.key)"
          :aria-label="`Send to ${chat.name}`" data-testid="chat-target-tick" @change="toggle(chat.key, ($event.target as HTMLInputElement).checked)"
        />
        <span v-else-if="pickable" class="tick none" aria-hidden="true" />
        <label class="main" :for="pickable && chat.cantSend === undefined ? `pick-${ident}-${chat.key}` : undefined">
          <span class="line">
            <span class="name" :title="chat.key">{{ chat.name }}</span>
            <UiBadge v-if="chat.kind === 'subagent'" tone="accent">subagent</UiBadge>
            <UiBadge v-if="chat.archived" tone="warn" data-testid="chat-target-archived">archived</UiBadge>
            <UiBadge v-if="chat.status !== undefined" :tone="chat.status === 'running' ? 'ok' : 'neutral'">{{ chat.status }}</UiBadge>
          </span>
          <span v-if="pickable && chat.unticked !== undefined && chat.cantSend === undefined" class="meta unticked" data-testid="chat-target-unticked">Left unticked: {{ chat.unticked }}</span>
          <span v-if="chat.cantSend !== undefined" class="meta why">Can't send: {{ chat.cantSend }}</span>
          <span v-else class="meta">
            <span v-if="chat.updated !== undefined">Updated {{ chat.updated }}</span>
            <span v-if="chat.delivery !== undefined" :class="{ paid: chat.delivery !== 'joined' }">{{ DELIVERY[chat.delivery] }}</span>
          </span>
        </label>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.targets { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3); border-radius: var(--radius); background: var(--surface-2); }
.heading { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.count { color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-normal, 400); }
.rows { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.row { display: flex; align-items: flex-start; gap: var(--space-2); min-width: 0; }
.row.off { color: var(--text-dim); }
.tick { flex: none; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent); }
.tick.none { display: inline-block; }
.main { display: grid; gap: 2px; flex: 1; min-width: 0; cursor: pointer; }
.row.off .main { cursor: default; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); min-width: 0; }
.name { min-width: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; gap: 0 var(--space-3); color: var(--text-dim); font-size: var(--text-xs); }
.paid { color: var(--warn); }
.why { color: var(--danger); }
.unticked { color: var(--warn); }
</style>
