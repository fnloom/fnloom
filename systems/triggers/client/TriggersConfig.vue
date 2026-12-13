<script setup lang="ts">
/**
 * The triggers config page, drawn with the SDK's config kit: the limits that keep reactions to events in check, in
 * words and each with its default (a blank limit is left out, so the default applies): how deep chains of reactions
 * may go, how often and how much one trigger may fire and spend, how much each person may have, what happens to a
 * firing that needs approval, and under Advanced how long firings are kept. A first run says the defaults suit most
 * hubs. People's own triggers are on the Triggers page, not here.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigChoice, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { LIMIT_DEFAULTS, type triggers } from '../shared/index.ts';
import { APPROVAL_OPTIONS, EMPTY_CONFIG, triggersProblems, withKeep, withLimit, type NumberLimit, type TriggersConfig } from './config.ts';

const props = defineProps<ConfigViewOf<typeof triggers>>();
const { Button } = useConfigParts();

const config = computed((): TriggersConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function limit(key: NumberLimit, value: number | undefined): void {
  props.change(withLimit(config.value, key, value));
}

const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => triggersProblems(config.value));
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
  <ConfigPage :problems="own" testid="triggers-config">
    <ConfigStart
      v-if="first" icon="zap" title="Start here: the defaults suit most hubs"
      body="People make triggers themselves, in a chat: something happens, and a fn of theirs runs as them. These limits keep that in check for everyone; each says its default."
      :steps="['Look over the limits below, and change any that don’t fit this hub.', 'Save. Blank limits keep their defaults, which may improve in later versions.']"
    >
      <component :is="Button" variant="primary" icon="check" data-testid="triggers-use-defaults" @click="props.change({})">Use the defaults</component>
    </ConfigStart>

    <ConfigSection title="Loops" about="Triggers that react to what other triggers did can chain; a chain stops this deep. A trigger never reacts to its own runs, nor twice to one thing in a chain." icon="repeat" testid="triggers-loops">
      <ConfigNumber
        :model-value="config.maxDepth" label="Deepest chain of reactions" help="From 1 (only events nothing caused) to 10." suffix="reactions"
        :fallback="LIMIT_DEFAULTS.maxDepth" :min="1" :max="10" :problem="at('maxDepth')" testid="triggers-max-depth" @update:model-value="limit('maxDepth', $event)"
      />
    </ConfigSection>

    <ConfigSection title="How often and how much" about="Per trigger, unless a trigger asks for less. Past a limit a firing is held back and recorded; a trigger that fails five times in a row, or is held back three hours in a row, pauses itself." icon="gauge" testid="triggers-rates">
      <ConfigNumber :model-value="config.perHour" label="Firings per trigger an hour" suffix="firings" :fallback="LIMIT_DEFAULTS.perHour" :min="1" :problem="at('perHour')" testid="triggers-per-hour" @update:model-value="limit('perHour', $event)" />
      <ConfigNumber :model-value="config.perDay" label="Firings per trigger a day" suffix="firings" :fallback="LIMIT_DEFAULTS.perDay" :min="1" :problem="at('perDay')" testid="triggers-per-day" @update:model-value="limit('perDay', $event)" />
      <ConfigNumber :model-value="config.parallel" label="Firings of one trigger at once" suffix="at once" :fallback="LIMIT_DEFAULTS.parallel" :min="1" :max="16" :problem="at('parallel')" testid="triggers-parallel" @update:model-value="limit('parallel', $event)" />
      <ConfigNumber :model-value="config.agentMaxSpend" label="Most one firing that asks a model may spend" help="An agent, or a message to a chat. In USD." :fallback="LIMIT_DEFAULTS.agentMaxSpend" :min="0" :problem="at('agentMaxSpend')" testid="triggers-agent-spend" @update:model-value="limit('agentMaxSpend', $event)" />
      <ConfigNumber :model-value="config.spendPerDay" label="Most one trigger may spend a day" help="In USD." :fallback="LIMIT_DEFAULTS.spendPerDay" :min="0" :problem="at('spendPerDay')" testid="triggers-spend-day" @update:model-value="limit('spendPerDay', $event)" />
    </ConfigSection>

    <ConfigSection title="How much each person may have" about="Limits per person, so one runaway trigger can’t use up the hub." icon="users" testid="triggers-people">
      <ConfigNumber :model-value="config.perPerson" label="Triggers per person" suffix="triggers" :fallback="LIMIT_DEFAULTS.perPerson" :min="1" :problem="at('perPerson')" testid="triggers-per-person" @update:model-value="limit('perPerson', $event)" />
      <ConfigNumber :model-value="config.perPersonDay" label="Firings per person a day" help="All of one person’s triggers together." suffix="firings" :fallback="LIMIT_DEFAULTS.perPersonDay" :min="1" :problem="at('perPersonDay')" testid="triggers-person-day" @update:model-value="limit('perPersonDay', $event)" />
    </ConfigSection>

    <ConfigSection title="Firings that need approval" about="A firing whose fn asks before it acts (sending, deleting, spending), with nobody in a chat." icon="shield" testid="triggers-approvals">
      <ConfigChoice v-model="approvals" label="When a firing needs approval" :options="APPROVAL_OPTIONS" look="cards" :problem="at('approvals')" testid="triggers-approvals-choice" />
      <ConfigNumber v-if="approvals === 'wait'" :model-value="config.approvalWait" label="It waits up to" kind="duration" :fallback="LIMIT_DEFAULTS.approvalWait" :min="60000" :problem="at('approvalWait')" testid="triggers-approval-wait" @update:model-value="limit('approvalWait', $event)" />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How late an event may arrive and still matter, and how long firings are kept." testid="triggers-advanced">
      <ConfigNumber :model-value="config.backlog" label="Too late to react" help="For triggers that skip backlog (notices): an event older than this when it arrives is skipped." kind="duration" :fallback="LIMIT_DEFAULTS.backlog" :min="0" :problem="at('backlog')" testid="triggers-backlog" @update:model-value="limit('backlog', $event)" />
      <ConfigNumber :model-value="config.keep?.days" label="Days firings are kept" suffix="days" :fallback="LIMIT_DEFAULTS.keep.days" :min="1" :problem="at('keep.days')" testid="triggers-keep-days" @update:model-value="props.change(withKeep(config, { days: $event }))" />
      <ConfigNumber :model-value="config.keep?.failedDays" label="Days failed and refused firings are kept" suffix="days" :fallback="LIMIT_DEFAULTS.keep.failedDays" :min="1" :problem="at('keep.failedDays')" testid="triggers-keep-failed" @update:model-value="props.change(withKeep(config, { failedDays: $event }))" />
      <ConfigNumber :model-value="config.keep?.skipped" label="Skipped firings kept per trigger" help="Events its condition said no to are counted; only the newest are kept." suffix="firings" :fallback="LIMIT_DEFAULTS.keep.skipped" :min="0" :problem="at('keep.skipped')" testid="triggers-keep-skipped" @update:model-value="props.change(withKeep(config, { skipped: $event }))" />
    </ConfigAdvanced>

    <p class="note">People’s own triggers are on their <strong>Triggers</strong> page.</p>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; padding: 0 var(--space-1); color: var(--text-dim); font-size: var(--text-sm); }
</style>
