<script setup lang="ts">
/**
 * At the foot of the thread when the last turn went wrong: an amber notice with the reason clamped to a few lines
 * behind Show more, and Retry. A turn whose agent stopped at its step limit or was cancelled can carry on instead:
 * Continue is the primary action there, and Retry (which undoes the turn and starts again; the thread asks first) the
 * secondary, offered only while the turn can be undone. A turn a limit stopped says which (`LimitNotice`), with
 * Continue with more and Change limit there. A turn cancelled before its agent wrote anything shows it
 * with no reason. From the second failure in a row it also suggests a new chat. A fatal stop reads as a terminal
 * banner.
 */
import type { LimitHit } from '@fnloom/core';
import { ref } from 'vue';
import { UiButton, UiIcon } from '../../ui/index.ts';
import type { LimitChoice } from '../logic/limits.ts';
import LimitNotice from './limits/LimitNotice.vue';

withDefaults(defineProps<{
  reason: string; failures: number; fatal?: boolean; continuable?: boolean; /** The turn can be undone and asked again (only the latest standing turn can). */ retryable?: boolean;
  /** The limit the turn stopped at: said with its actions (`LimitNotice`) in place of the plain Continue. */
  limit?: LimitHit | undefined; mayChange?: boolean; admin?: boolean; busy?: boolean;
}>(), { fatal: false, continuable: false, retryable: true, limit: undefined, mayChange: false, admin: false, busy: false });
const emit = defineEmits<{ retry: []; continue: []; fresh: []; apply: [choice: LimitChoice]; request: [] }>();
const open = ref(false);
</script>

<template>
  <div class="notice" :class="{ fatal: fatal && !continuable }" role="alert" data-testid="turn-failed">
    <UiIcon :name="fatal && !continuable ? 'error' : 'warning'" :size="18" />
    <div class="text">
      <LimitNotice v-if="limit" :limit="limit" :may-change="mayChange" :admin="admin" :busy="busy" @apply="emit('apply', $event)" @request="emit('request')" />
      <p v-else class="title">{{ continuable ? 'The agent stopped before it finished' : fatal ? 'This turn stopped' : 'The agent couldn\'t finish that' }}</p>
      <!-- a limit's notice says why already: the answer's words aren't repeated under it -->
      <p v-if="reason !== '' && !limit" class="reason" :class="{ open }">{{ reason }}</p>
      <button v-if="reason.length > 160 && !limit" type="button" class="more" @click="open = !open">{{ open ? 'Show less' : 'Show more' }}</button>
    </div>
    <div class="actions">
      <UiButton v-if="failures >= 2" size="sm" variant="ghost" @click="emit('fresh')">New chat</UiButton>
      <UiButton
        v-if="retryable" size="sm" :variant="continuable ? 'ghost' : 'secondary'" icon="refresh" data-testid="retry"
        :title="continuable ? 'Undo this turn and send the message again' : undefined" @click="emit('retry')"
      >
        Retry
      </UiButton>
      <UiButton
        v-if="continuable && !limit" size="sm" variant="primary" icon="play" data-testid="continue"
        title="Carry on from where the agent stopped, with a fresh step budget" @click="emit('continue')"
      >
        Continue
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
.notice { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--space-3); padding: var(--space-3) var(--space-4); border: 1px solid var(--warn); border-radius: var(--radius-lg); background: var(--warn-soft); color: var(--text); animation: ui-rise-in var(--medium) var(--ease); }
.notice > :first-child { color: var(--warn); flex: none; margin-top: 2px; }
.fatal { border-color: var(--danger); background: var(--danger-soft); }
.fatal > :first-child { color: var(--danger); }
.text { display: grid; gap: 2px; flex: 1 1 240px; min-width: 0; }
.title { margin: 0; font-weight: var(--weight-medium); }
.reason { margin: 0; color: var(--text-dim); font-size: var(--text-sm); display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.reason.open { display: block; }
.more { justify-self: start; padding: 0; border: 0; background: transparent; color: var(--text); font-size: var(--text-sm); text-decoration: underline; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-left: auto; }
</style>
