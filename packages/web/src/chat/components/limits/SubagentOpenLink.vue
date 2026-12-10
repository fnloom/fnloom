<script setup lang="ts">
/**
 * "Open" for a `hub/subagent` call wherever it shows (its background pill, its run's details): opens the subagent's
 * chat like any chat. It reads which chat that is (`subagentView`) and shows nothing until it knows, or for any other run.
 */
import { SUBAGENT_FN, type RunId, type SessionId } from '@fnloom/core';
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStoresIfAny } from '../../../state/stores.ts';

const props = withDefaults(defineProps<{ run: RunId; fn: string; label?: string }>(), { label: 'Open' });
const stores = useStoresIfAny();
const session = ref<SessionId | undefined>(undefined);

onMounted(() => {
  if (props.fn !== SUBAGENT_FN || stores === undefined) { return; }
  void stores.limits.subagent({ run: props.run }).then((view) => { session.value = view?.session; });
});
</script>

<template>
  <RouterLink v-if="session" class="open-subagent" :to="links.session(session)" :aria-label="`${label}: the subagent's chat`" data-testid="subagent-open-link">{{ label }}</RouterLink>
</template>

<style scoped>
.open-subagent { flex: none; padding: 0 var(--space-2); color: var(--accent); font-size: var(--text-xs); font-weight: var(--weight-medium); white-space: nowrap; }
</style>
