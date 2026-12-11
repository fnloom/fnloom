<script setup lang="ts">
/**
 * One notification: its reason's icon, title, a short body, when it came and whether it's unread. The row's main
 * button opens what it's about (`open`); beside it, its second link when it has one (`also`, such as History) and a
 * separate button that marks it read without opening it. A notification that says how something went (`tone`) shows
 * that in its icon's colour, quietly.
 *
 * A chat notice (`hub/notify_me`) shows its urgency (an Urgent mark when high; quieter when low) and, until it is
 * answered, its buttons and Reply under it: a button sends its answer into the chat as the person's message; Reply
 * opens the reply page.
 */
import type { Notification } from '@fnloom/core';
import { computed, inject } from 'vue';
import { routerKey } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiBadge, UiButton, UiIcon, UiIconButton, fullTime, relativeTime } from '../../ui/index.ts';
import { lookOf } from './reasons.ts';

const props = withDefaults(defineProps<{ notification: Notification; now: number; compact?: boolean }>(), { compact: false });
defineEmits<{ open: [notification: Notification]; also: [notification: Notification]; read: [notification: Notification] }>();

const look = computed(() => lookOf(props.notification));
const stores = useStoresIfAny();
const router = inject(routerKey, undefined);
/** Whether it still takes an answer here: buttons or a reply, not answered yet. */
const answerable = computed(() => props.notification.answered === undefined && props.notification.resolved === undefined
  && ((props.notification.actions?.length ?? 0) > 0 || props.notification.reply === true));
const busy = computed(() => stores?.notices.answeringId.value === props.notification.id);

/** Send a button's answer into its chat. */
async function press(action: string): Promise<void> {
  if (stores === undefined) return;
  const done = await stores.notices.answer({ notification: props.notification.id, action });
  if (!done.ok) { stores.toasts.error(done.problem); return; }
  const title = props.notification.actions?.find((a) => a.id === action)?.title ?? action;
  stores.inbox.answered(props.notification.id, `Answered: ${title}`, { at: Date.now(), action: title });
  stores.toasts.ok('Sent to the chat');
}

function reply(): void {
  void router?.push(links.reply(props.notification.id));
}
</script>

<template>
  <li
    class="row" :class="{ unread: !notification.read, resolved: notification.resolved !== undefined, compact, urgent: notification.urgency === 'high', low: notification.urgency === 'low' }"
    :data-testid="`notification-${notification.id}`"
  >
    <div class="main">
      <button type="button" class="open" @click="$emit('open', notification)">
        <span class="mark" :class="`tone-${notification.urgency === 'high' && notification.resolved === undefined ? 'warn' : look.tone}`"><UiIcon :name="look.icon" :size="16" /></span>
        <span class="text">
          <span class="top">
            <span class="title">{{ notification.title }}</span>
            <UiBadge v-if="notification.urgency === 'high' && notification.resolved === undefined" tone="warn" data-testid="notification-urgent">Urgent</UiBadge>
            <time class="time" :datetime="new Date(notification.createdAt).toISOString()" :title="fullTime(notification.createdAt)">{{ relativeTime(notification.createdAt, now) }}</time>
          </span>
          <span v-if="notification.body !== ''" class="body">{{ notification.body }}</span>
          <span class="reason" :class="`tone-${look.tone}`" data-testid="notification-reason">
            <span v-if="!notification.read" class="dot" aria-hidden="true" />
            {{ look.label }}<span v-if="!notification.read" class="sr-only">, unread</span>
          </span>
        </span>
      </button>
      <div class="side">
        <UiButton v-if="notification.also" class="also" size="sm" variant="ghost" data-testid="notification-also" @click="$emit('also', notification)">{{ notification.also.label }}</UiButton>
        <UiIconButton v-if="!notification.read" class="read" icon="check" label="Mark as read" size="sm" @click="$emit('read', notification)" />
      </div>
    </div>
    <div v-if="answerable && stores !== undefined" class="answers" data-testid="notification-answers">
      <UiButton
        v-for="action in notification.actions ?? []" :key="action.id" size="sm" variant="secondary" :disabled="busy"
        :data-testid="`notification-action-${action.id}`" @click="press(action.id)"
      >
        {{ action.title }}
      </UiButton>
      <UiButton v-if="notification.reply" size="sm" variant="ghost" icon="reply" :disabled="busy" data-testid="notification-reply" @click="reply">Reply</UiButton>
    </div>
  </li>
</template>

<style scoped>
.row {
  display: grid; gap: 0; list-style: none; border-radius: var(--radius);
  transition: background-color var(--fast) var(--ease); animation: ui-rise-in var(--medium) var(--ease);
}
.row:hover { background: var(--surface-2); }
.main { display: flex; align-items: center; gap: var(--space-1); padding-right: var(--space-2); min-width: 0; }
.open {
  display: flex; align-items: flex-start; gap: var(--space-3); flex: 1; min-width: 0; padding: var(--space-3) var(--space-2) var(--space-3) var(--space-4);
  border: 0; border-radius: var(--radius); background: transparent; text-align: left;
}
.open:focus-visible { outline: none; box-shadow: inset var(--ring); }
.compact .open { padding: var(--space-2) var(--space-1) var(--space-2) var(--space-3); }
.mark { display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: var(--radius); background: var(--tone-soft); color: var(--tone); }
.text { display: grid; gap: 2px; flex: 1; min-width: 0; }
.top { display: flex; align-items: baseline; gap: var(--space-2); min-width: 0; }
.title { flex: 1; min-width: 0; font-weight: var(--weight-medium); color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.unread .title { font-weight: var(--weight-strong); }
.time { flex: none; color: var(--text-faint); font-size: var(--text-xs); }
.body { color: var(--text-dim); font-size: var(--text-sm); display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.reason { display: flex; align-items: center; gap: 6px; color: var(--text-faint); font-size: var(--text-xs); }
.reason.tone-danger, .reason.tone-warn { color: var(--tone); font-weight: var(--weight-medium); }
/* what was already settled steps back, so what still needs someone stands out */
.resolved .open { opacity: 0.62; }
.resolved .title { color: var(--text-dim); font-weight: var(--weight-medium); }
.resolved .mark { background: var(--surface-2); color: var(--text-faint); }
/* a notice that can wait reads quieter; an urgent one keeps a warm edge until it is settled */
.low:not(.resolved) .title { font-weight: var(--weight-medium); color: var(--text-dim); }
.urgent:not(.resolved) { box-shadow: inset 3px 0 0 var(--warn, var(--accent)); }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
.side { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-1); flex: none; min-width: var(--control-sm); }
.also { white-space: nowrap; }
.read { opacity: 0; transition: opacity var(--fast) var(--ease); }
.row:hover .read, .row:focus-within .read { opacity: 1; }
@media (hover: none) { .read { opacity: 1; } }
.answers { display: flex; flex-wrap: wrap; gap: var(--space-2); padding: 0 var(--space-4) var(--space-3) calc(var(--space-4) + 32px + var(--space-3)); }
.compact .answers { padding: 0 var(--space-2) var(--space-2) calc(var(--space-3) + 32px + var(--space-3)); }
</style>
