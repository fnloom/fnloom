<script setup lang="ts">
/**
 * tasks' config page, drawn with the SDK's config kit: the limits that keep tasks in check, in plain words and each
 * with its default (a blank limit is left out, so the default applies): how much agents may change, the size of a
 * plan and a board, how long a claim lasts, what executors may be and how a level of ready tasks runs. A first run
 * says the defaults suit most hubs. Boards, types and executors themselves are on the Tasks pages, which it links to.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigNumber, ConfigPage, ConfigSection, ConfigStart, ConfigToggle } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, useConfigParts, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { EXECUTOR_TARGETS, LIMIT_DEFAULTS, type tasks } from '../shared/index.ts';
import { EMPTY_CONFIG, TARGET_WORDS, targetsOf, tasksProblems, withLimit, withTarget, type NumberLimit, type TasksConfig } from './config.ts';

const props = defineProps<ConfigViewOf<typeof tasks>>();
const { Button, Icon } = useConfigParts();

const config = computed((): TasksConfig => props.config ?? EMPTY_CONFIG);
const first = computed(() => props.config === undefined);
function limit(key: NumberLimit, value: number | undefined): void {
  props.change(withLimit(config.value, key, value));
}

// ── problems: ours in words; a field shows the type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => tasksProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

const targets = computed(() => targetsOf(config.value));
const noTargets = computed(() => targets.value.length === 0);
const advancedOpen = ref(config.value.tasksPerBoard !== undefined || config.value.relationsPerTask !== undefined || config.value.tasksPerCall !== undefined);
/** The tasks pages, where boards, types and executors are set up. */
const TASKS_SETUP = '/s/tasks/setup';
const MINUTE = 60_000;
</script>

<template>
  <ConfigPage :problems="own" testid="tasks-config">
    <ConfigStart
      v-if="first" icon="check" title="Start here: the defaults suit most hubs"
      body="People and agents keep their tasks on boards. These limits keep agents in check and boards a sensible size; each says its default."
      :steps="['Look over the limits below, and change any that don’t fit this hub.', 'Save. Blank limits keep their defaults, which may improve in later versions.']"
    >
      <component :is="Button" variant="primary" icon="check" data-testid="tasks-use-defaults" @click="props.change({})">Use the defaults</component>
    </ConfigStart>

    <ConfigSection title="What agents may change" about="Agents make and update tasks as they work. These caps stop a runaway agent from flooding a board." icon="cpu" testid="tasks-agents">
      <ConfigNumber
        :model-value="config.agentChangesPerRun" label="Changes in one agent run" help="Tasks made, changed or moved by one run of an agent. Past this, its further changes are refused and it is told why." suffix="changes"
        :fallback="LIMIT_DEFAULTS.agentChangesPerRun" :min="1" :problem="at('agentChangesPerRun')" testid="tasks-agent-per-run" @update:model-value="limit('agentChangesPerRun', $event)"
      />
      <ConfigNumber
        :model-value="config.agentChangesPerDay" label="Changes agents make for one person a day" help="All the agents working for one person together, in any 24 hours. People’s own changes never count." suffix="changes"
        :fallback="LIMIT_DEFAULTS.agentChangesPerDay" :min="1" :problem="at('agentChangesPerDay')" testid="tasks-agent-per-day" @update:model-value="limit('agentChangesPerDay', $event)"
      />
    </ConfigSection>

    <ConfigSection title="Claims" about="Whoever starts a task claims it, so two people or agents don’t do the same work. A claim runs out unless it is renewed." icon="hand" testid="tasks-claims">
      <ConfigNumber
        :model-value="config.lease" label="A claim lasts" help="Agents renew their claim while they work. When one stops renewing (it crashed, the person left), the task is free to take again after this long." kind="duration"
        :fallback="LIMIT_DEFAULTS.lease" :min="MINUTE" :problem="at('lease')" testid="tasks-lease" @update:model-value="limit('lease', $event)"
      />
    </ConfigSection>

    <ConfigSection title="Executors" about="An executor works on a board’s tasks by itself: an agent, a chat or Claude Code takes each task as it becomes ready." icon="play" testid="tasks-executors">
      <div class="targets" data-testid="tasks-targets">
        <p class="note">What people may set up as an executor:</p>
        <ConfigToggle
          v-for="target in EXECUTOR_TARGETS" :key="target" :model-value="targets.includes(target)" :label="TARGET_WORDS[target].label" :help="TARGET_WORDS[target].help"
          :testid="`tasks-target-${target}`" @update:model-value="props.change(withTarget(config, target, $event))"
        />
        <p v-if="noTargets" class="note warn" data-testid="tasks-no-targets"><component :is="Icon" name="alert-triangle" :size="14" />Nobody can set up an executor; the ones there are stop taking tasks.</p>
      </div>
      <ConfigNumber
        :model-value="config.levelParallel" label="Tasks run at once in a level" help="Run ready tasks works through a plan a level at a time: the tasks of one level that can go together run side by side, up to this many." suffix="tasks"
        :fallback="LIMIT_DEFAULTS.levelParallel" :min="1" :max="64" :problem="at('levelParallel')" testid="tasks-level-parallel" @update:model-value="limit('levelParallel', $event)"
      />
      <ConfigNumber
        :model-value="config.levelWait" label="Wait for one task’s run up to" help="How long Run ready tasks waits for a task’s executor to finish before it counts the task as not done and moves on." kind="duration"
        :fallback="LIMIT_DEFAULTS.levelWait" :min="MINUTE" :problem="at('levelWait')" testid="tasks-level-wait" @update:model-value="limit('levelWait', $event)"
      />
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="How big a plan, a board and a task’s links may get." testid="tasks-advanced">
      <ConfigNumber
        :model-value="config.tasksPerCall" label="Tasks made in one go" help="A whole plan made at once (a chat’s or an agent’s tasks/create). Larger plans are made in parts." suffix="tasks"
        :fallback="LIMIT_DEFAULTS.tasksPerCall" :min="1" :max="1000" :problem="at('tasksPerCall')" testid="tasks-per-call" @update:model-value="limit('tasksPerCall', $event)"
      />
      <ConfigNumber
        :model-value="config.tasksPerBoard" label="Open tasks on one board" help="Done and cancelled tasks don’t count. Past this, new tasks on the board are refused until some are finished." suffix="tasks"
        :fallback="LIMIT_DEFAULTS.tasksPerBoard" :min="1" :problem="at('tasksPerBoard')" testid="tasks-per-board" @update:model-value="limit('tasksPerBoard', $event)"
      />
      <ConfigNumber
        :model-value="config.relationsPerTask" label="Links on one task" help="Its steps, what it waits for, what waits for it and related tasks, together." suffix="links"
        :fallback="LIMIT_DEFAULTS.relationsPerTask" :min="1" :problem="at('relationsPerTask')" testid="tasks-relations" @update:model-value="limit('relationsPerTask', $event)"
      />
    </ConfigAdvanced>

    <p class="note foot">
      <span>Boards, task types, categories and executors are set up on the <strong>Tasks</strong> pages.</span>
      <a class="link" :href="TASKS_SETUP" data-testid="tasks-setup-link"><component :is="Icon" name="settings" :size="14" />Open the tasks setup</a>
    </p>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.warn { display: flex; align-items: center; gap: var(--space-1); color: var(--warn); }
.targets { display: grid; gap: var(--space-2); }
.foot { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); padding: 0 var(--space-1); }
.link { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--accent); text-decoration: none; }
.link:hover { text-decoration: underline; }
</style>
