<script setup lang="ts">
/**
 * The hooks config page, drawn with the SDK's config kit: the limits that keep reactions to events in check, in
 * words and each with its default (a blank limit is left out, so the default applies): how deep chains of reactions
 * may go, how often and how much one hook may fire and spend, how much each person may have, what happens to a
 * firing that needs approval, and under Advanced how long firings are kept. A first run says the defaults suit most
 * hubs. People's own hooks are on the Hooks page, not here.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigChoice, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { LIMIT_DEFAULTS, type hooks } from '../shared/index.ts';
import { APPROVAL_OPTIONS, EMPTY_CONFIG, hooksProblems, withKeep, withLimit, type NumberLimit, type HooksConfig } from './config.ts';

const props = defineProps<ConfigViewOf<typeof hooks>>();
const { Button } = useConfigParts();

const config = computed((): HooksConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function limit(key: NumberLimit, value: number | undefined): void {
  props.change(withLimit(config.value, key, value));
}

const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => hooksProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

const approvals = computed({
  get: (): string => config.value.approvals ?? LIMIT_DEFAULTS.approvals,
  set: (next: string) => {
    const { approvals: _old, ...rest } = config.value;
    props.change(next === 'refuse' ? { ...rest, approvals: 'refuse' } : rest);
  },
});
const advancedOpen = ref(config.value.keep !== undefined || config.value.backlog !== undefined);
</script>

<template>
  <ConfigPage :problems="own" testid="hooks-config">
    <ConfigStart
      v-if="first" icon="sparkles" title="Start here: the defaults suit most hubs"
      body="People make hooks themselves, in a chat: something happens, and a fn of theirs runs as them. These limits keep that in check for everyone; each says its default."
      :steps="['Look over the limits below, and change any that don’t fit this hub.', 'Save. Blank limits keep their defaults, which may improve in later versions.']"
    >
      <component :is="Button" variant="primary" icon="check" data-testid="hooks-use-defaults" @click="props.change({})">Use the defaults</component>
    </ConfigStart>

    <ConfigSection title="Loops" about="Hooks that react to what other hooks did can chain; a chain stops this deep. A hook never reacts to its own runs, nor twice to one thing in a chain." icon="refresh" testid="hooks-loops">
      <ConfigNumber
        :model-value="config.maxDepth" label="Deepest chain of reactions" help="From 1 (only events nothing caused) to 10." suffix="reactions"
        :fallback="LIMIT_DEFAULTS.maxDepth" :min="1" :max="10" :problem="at('maxDepth')" testid="hooks-max-depth" @update:model-value="limit('maxDepth', $event)"
      />
    </ConfigSection>

    <ConfigSection title="How often and how much" about="Per hook, unless a hook asks for less. Past a limit a firing is held back and recorded; a hook that fails five times in a row, or is held back three hours in a row, pauses itself." icon="gauge" testid="hooks-rates">
      <ConfigNumber :model-value="config.perHour" label="Firings per hook an hour" suffix="firings" :fallback="LIMIT_DEFAULTS.perHour" :min="1" :problem="at('perHour')" testid="hooks-per-hour" @update:model-value="limit('perHour', $event)" />
      <ConfigNumber :model-value="config.perDay" label="Firings per hook a day" suffix="firings" :fallback="LIMIT_DEFAULTS.perDay" :min="1" :problem="at('perDay')" testid="hooks-per-day" @update:model-value="limit('perDay', $event)" />
      <ConfigNumber :model-value="config.parallel" label="Firings of one hook at once" suffix="at once" :fallback="LIMIT_DEFAULTS.parallel" :min="1" :max="16" :problem="at('parallel')" testid="hooks-parallel" @update:model-value="limit('parallel', $event)" />
      <ConfigNumber :model-value="config.agentMaxSpend" label="Most one firing that asks a model may spend" help="An agent, or a message to a chat. In USD." :fallback="LIMIT_DEFAULTS.agentMaxSpend" :min="0" :problem="at('agentMaxSpend')" testid="hooks-agent-spend" @update:model-value="limit('agentMaxSpend', $event)" />
      <ConfigNumber :model-value="config.spendPerDay" label="Most one hook may spend a day" help="In USD." :fallback="LIMIT_DEFAULTS.spendPerDay" :min="0" :problem="at('spendPerDay')" testid="hooks-spend-day" @update:model-value="limit('spendPerDay', $event)" />
    </ConfigSection>

    <ConfigSection title="How much each person may have" about="Limits per person, so one runaway hook can’t use up the hub." icon="users" testid="hooks-people">
      <ConfigNumber :model-value="config.perPerson" label="Hooks per person" suffix="hooks" :fallback="LIMIT_DEFAULTS.perPerson" :min="1" :problem="at('perPerson')" testid="hooks-per-person" @update:model-value="limit('perPerson', $event)" />
      <ConfigNumber :model-value="config.perPersonDay" label="Firings per person a day" help="All of one person’s hooks together." suffix="firings" :fallback="LIMIT_DEFAULTS.perPersonDay" :min="1" :problem="at('perPersonDay')" testid="hooks-person-day" @update:model-value="limit('perPersonDay', $event)" />
    </ConfigSection>

    <ConfigSection title="Firings that need approval" about="A firing whose fn asks before it acts (sending, deleting, spending), with nobody in a chat." icon="shield" testid="hooks-approvals">
      <ConfigChoice v-model="approvals" label="When a firing needs approval" :options="APPROVAL_OPTIONS" look="cards" :problem="at('approvals')" testid="hooks-approvals-choice" />
      <ConfigNumber v-if="approvals === 'wait'" :model-value="config.approvalWait" label="It waits up to" kind="duration" :fallback="LIMIT_DEFAULTS.approvalWait" :min="60000" :problem="at('approvalWait')" testid="hooks-approval-wait" @update:model-value="limit('approvalWait', $event)" />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How late an event may arrive and still matter, and how long firings are kept." testid="hooks-advanced">
      <ConfigNumber :model-value="config.backlog" label="Too late to react" help="For hooks that skip backlog (notices): an event older than this when it arrives is skipped." kind="duration" :fallback="LIMIT_DEFAULTS.backlog" :min="0" :problem="at('backlog')" testid="hooks-backlog" @update:model-value="limit('backlog', $event)" />
      <ConfigNumber :model-value="config.keep?.days" label="Days firings are kept" suffix="days" :fallback="LIMIT_DEFAULTS.keep.days" :min="1" :problem="at('keep.days')" testid="hooks-keep-days" @update:model-value="props.change(withKeep(config, { days: $event }))" />
      <ConfigNumber :model-value="config.keep?.failedDays" label="Days failed and refused firings are kept" suffix="days" :fallback="LIMIT_DEFAULTS.keep.failedDays" :min="1" :problem="at('keep.failedDays')" testid="hooks-keep-failed" @update:model-value="props.change(withKeep(config, { failedDays: $event }))" />
      <ConfigNumber :model-value="config.keep?.skipped" label="Skipped firings kept per hook" help="Events its condition said no to are counted; only the newest are kept." suffix="firings" :fallback="LIMIT_DEFAULTS.keep.skipped" :min="0" :problem="at('keep.skipped')" testid="hooks-keep-skipped" @update:model-value="props.change(withKeep(config, { skipped: $event }))" />
    </ConfigAdvanced>

    <p class="note">People’s own hooks are on their <strong>Hooks</strong> page.</p>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; padding: 0 var(--space-1); color: var(--text-dim); font-size: var(--text-sm); }
</style>
