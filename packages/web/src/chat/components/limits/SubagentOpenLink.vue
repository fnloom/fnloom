<script setup lang="ts">
/**
 * The way into the chat of a run that hosts an agent (`AGENT_HOST_FNS`: a `hub/subagent` call, a plan's research,
 * `hub/plan_research`, whose plan agent works in its own chat), wherever it shows (its background pill, its run's
 * details, its card): opens that chat like any chat, live while it works. It reads which chat that is (`subagentView`,
 * for the run's person or an admin) and shows nothing until it knows, or for any other run; it reads again when the
 * run's status moves (a research waiting on its approval card has no chat until it starts). `prominent` draws it as a
 * button that says what it does ("Watch the agent" while it works, "Open the agent's chat" after).
 */
import type { RunId, RunStatus, SessionId } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStoresIfAny } from '../../../state/stores.ts';
import { UiIcon } from '../../../ui/index.ts';
import { AGENT_HOST_FNS, watchLabel } from '../../logic/watch.ts';

const props = withDefaults(defineProps<{ run: RunId; fn: string; status?: RunStatus | undefined; label?: string; prominent?: boolean }>(), { status: undefined, label: '', prominent: false });
const stores = useStoresIfAny();
const session = ref<SessionId | undefined>(undefined);
const working = ref(false);

async function load(): Promise<void> {
  if (!AGENT_HOST_FNS.has(props.fn) || stores === undefined) { return; }
  const view = await stores.limits.subagent({ run: props.run });
  session.value = view?.session;
  working.value = view?.working === true;
}

onMounted(() => { void load(); });
watch(() => [props.run, props.status], () => { void load(); });

const text = computed(() => (props.label !== '' ? props.label : props.prominent ? watchLabel('agent', working.value) : 'Open'));
</script>

<template>
  <RouterLink
    v-if="session" class="open-subagent" :class="{ prominent, working: prominent && working }" :to="links.session(session)" :aria-label="`${text}: the agent's own chat`"
    data-testid="subagent-open-link" :data-working="working ? 'yes' : 'no'"
  >
    <UiIcon v-if="prominent" :name="working ? 'eye' : 'chat'" :size="14" />{{ text }}
  </RouterLink>
</template>

<style scoped>
.open-subagent { flex: none; padding: 0 var(--space-2); color: var(--accent); font-size: var(--text-xs); font-weight: var(--weight-medium); white-space: nowrap; }
.open-subagent.prominent {
  display: inline-flex; align-items: center; gap: var(--space-2); min-height: 32px; padding: 0 var(--space-3); border: 1px solid var(--accent-soft-strong);
  border-radius: var(--radius); background: var(--accent-soft); font-size: var(--text-sm); text-decoration: none;
}
.open-subagent.prominent:hover { background: var(--accent-soft-strong); }
.open-subagent.prominent:focus-visible { outline: none; box-shadow: var(--ring); }
</style>
