<script setup lang="ts">
/**
 * At the top of a subagent's chat opened like any chat: a breadcrumb back to the chat that started it, what it is, its
 * limits and what it has used (`SubagentPanel`, with the quick raises and Continue), and "Wrap up", which tells it to
 * stop calling fns and answer with what it has. The person can also write to it in the box below while it works
 * (it reads the message at its next step), or once it stopped (the message carries it on, as Continue does); its
 * answer still goes back to the chat that started it.
 */
import type { RunId, SessionId } from '@fnloom/core';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStoresIfAny } from '../../../state/stores.ts';
import { UiButton, UiIcon } from '../../../ui/index.ts';
import SubagentPanel from './SubagentPanel.vue';

const props = defineProps<{
  /** The `hub/subagent` call it answers for now. */
  call: RunId;
  /** The chat that started it. */
  parent: SessionId | undefined;
  working: boolean;
  now: number;
}>();
const emit = defineEmits<{ wrapUp: [] }>();
const stores = useStoresIfAny();
/** The parent chat's title, when the chat list has it. */
const parentTitle = computed(() => (props.parent === undefined ? undefined : stores?.chat.sessions.items.value.find((one) => one.id === props.parent)?.title));
const run = computed(() => ({ id: props.call, status: props.working ? 'running' as const : 'done' as const }));
</script>

<template>
  <div class="bar" data-testid="subagent-bar">
    <nav class="crumbs" aria-label="Where this subagent came from">
      <RouterLink v-if="parent" class="back" :to="links.session(parent)" data-testid="subagent-back">
        <UiIcon name="chevron-left" :size="14" /><span>{{ parentTitle ?? 'The chat that started it' }}</span>
      </RouterLink>
      <span class="what">Subagent<span v-if="working" class="working"> · working</span></span>
      <UiButton v-if="working" size="sm" variant="ghost" icon="stop" data-testid="subagent-wrap-up" title="Tell it to stop calling fns and answer with what it has" @click="emit('wrapUp')">Wrap up</UiButton>
    </nav>
    <SubagentPanel :run="run" :now="now" :openable="false" />
  </div>
</template>

<style scoped>
.bar { display: grid; flex: none; align-content: start; gap: var(--space-2); padding: var(--space-2) var(--space-4); border-bottom: 1px solid var(--border); }
.crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
.back { display: inline-flex; align-items: center; gap: 2px; min-width: 0; max-width: 60%; color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.what { color: var(--text-dim); }
.working { color: var(--accent); }
</style>
