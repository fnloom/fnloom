<script setup lang="ts">
/**
 * schedule's config page, drawn with the SDK's config kit: the limits that keep scheduled runs in check, in words and
 * each with its default (a blank limit is left out, so the default applies): how much each person may schedule, how
 * close together and how late runs may be, what happens to a run that needs approval, and under Advanced how long
 * each schedule's history is kept. A first run says the defaults suit most hubs. People's own schedules are on the
 * Schedule page, not here; the page links to every schedule on the hub.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigChoice, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { LIMIT_DEFAULTS, type schedule } from '../shared/index.ts';
import { APPROVAL_OPTIONS, EMPTY_CONFIG, scheduleProblems, withKeep, withLimit, type NumberLimit, type ScheduleConfig } from './config.ts';

const props = defineProps<ConfigViewOf<typeof schedule>>();
const { Button, Icon } = useConfigParts();

const config = computed((): ScheduleConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function limit(key: NumberLimit, value: number | undefined): void {
  props.change(withLimit(config.value, key, value));
}

// ── problems: ours in words; a field shows the type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => scheduleProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── approvals: left out for the default (wait) ──
const approvals = computed({
  get: (): string => config.value.approvals ?? LIMIT_DEFAULTS.approvals,
  set: (next: string) => {
    const { approvals: _old, ...rest } = config.value;
    props.change(next === 'refuse' ? { ...rest, approvals: 'refuse' } : rest);
  },
});

const advancedOpen = ref(config.value.keep !== undefined);
/** Every schedule on the hub (the system's admin page). */
const ALL_SCHEDULES = '/s/schedule/all';
</script>

<template>
  <ConfigPage :problems="own" testid="schedule-config">
    <ConfigStart
      v-if="first" icon="clock" title="Start here: the defaults suit most hubs"
      body="People schedule runs themselves, in a chat or on the Schedule page. These limits keep that in check for everyone; each says its default."
      :steps="['Look over the limits below, and change any that don’t fit this hub.', 'Save. Blank limits keep their defaults, which may improve in later versions.']"
    >
      <component :is="Button" variant="primary" icon="check" data-testid="schedule-use-defaults" @click="props.change({})">Use the defaults</component>
    </ConfigStart>

    <ConfigSection title="How much each person may schedule" about="Limits per person, so one runaway schedule can’t use up the hub." icon="users" testid="schedule-amounts">
      <ConfigNumber
        :model-value="config.perPerson" label="Schedules per person" help="How many schedules one person may have at once; past this, adding one is refused." suffix="schedules"
        :fallback="LIMIT_DEFAULTS.perPerson" :min="1" :problem="at('perPerson')" testid="schedule-per-person" @update:model-value="limit('perPerson', $event)"
      />
      <ConfigNumber
        :model-value="config.firingsPerDay" label="Runs per person a day" help="All of one person’s schedules together, in any 24 hours; past this, runs are skipped and the person told." suffix="runs"
        :fallback="LIMIT_DEFAULTS.firingsPerDay" :min="1" :problem="at('firingsPerDay')" testid="schedule-per-day" @update:model-value="limit('firingsPerDay', $event)"
      />
    </ConfigSection>

    <ConfigSection title="Timing" about="How often one schedule may run, and what happens to runs missed while the hub was off." icon="clock" testid="schedule-timing">
      <ConfigNumber
        :model-value="config.minGap" label="Shortest gap between runs" help="Of one schedule. A schedule that asks for runs closer together is refused when it is made." kind="duration"
        :fallback="LIMIT_DEFAULTS.minGap" :min="60000" :problem="at('minGap')" testid="schedule-min-gap" @update:model-value="limit('minGap', $event)"
      />
      <ConfigNumber
        :model-value="config.grace" label="A missed run may still start up to" help="After its time, when the hub was off or busy. Later than this, it is skipped and the person told." kind="duration"
        :fallback="LIMIT_DEFAULTS.grace" :min="0" :problem="at('grace')" testid="schedule-grace" @update:model-value="limit('grace', $event)"
      />
    </ConfigSection>

    <ConfigSection title="Runs that need approval" about="A scheduled run whose fn asks before it acts (sending, deleting, spending) when nobody is in the chat." icon="shield" testid="schedule-approvals">
      <ConfigChoice v-model="approvals" label="When a run needs approval" :options="APPROVAL_OPTIONS" look="cards" :problem="at('approvals')" testid="schedule-approvals-choice" />
      <p class="note">{{ approvals === 'wait' ? 'A person can also let one schedule’s runs go ahead without asking, on its card or its page.' : 'People can’t let a schedule’s runs go ahead without asking either.' }}</p>
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How much of each schedule’s history of runs is kept." testid="schedule-advanced">
      <ConfigNumber
        :model-value="config.keep?.perSchedule" label="Runs kept per schedule" help="The newest are kept; older ones go first." suffix="runs"
        :fallback="LIMIT_DEFAULTS.keep.perSchedule" :min="1" :problem="at('keep.perSchedule')" testid="schedule-keep-runs"
        @update:model-value="props.change(withKeep(config, { perSchedule: $event }))"
      />
      <ConfigNumber
        :model-value="config.keep?.days" label="Days runs are kept" help="Runs older than this go, however few there are." suffix="days"
        :fallback="LIMIT_DEFAULTS.keep.days" :min="1" :problem="at('keep.days')" testid="schedule-keep-days"
        @update:model-value="props.change(withKeep(config, { days: $event }))"
      />
    </ConfigAdvanced>

    <p class="note foot">
      <span>People’s own schedules are on their <strong>Schedule</strong> page.</span>
      <a class="link" :href="ALL_SCHEDULES" data-testid="schedule-all"><component :is="Icon" name="calendar" :size="14" />See every schedule on the hub</a>
    </p>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.foot { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); padding: 0 var(--space-1); }
.link { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--accent); text-decoration: none; }
.link:hover { text-decoration: underline; }
</style>
