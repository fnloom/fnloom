<script setup lang="ts">
/**
 * The code system's config page, drawn with the SDK's config kit. code needs nothing to start: this page says so on a
 * first run, and sets how far one code fn's run may go (how long, how many fn calls), each empty field keeping the
 * machine's limit, which code is asked for and shown. A test run checks the program runtime works within the limits.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigCheck, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, onMounted, ref, watch } from 'vue';
import type { code } from '../shared/index.ts';
import { codeProblems, EMPTY_CONFIG, trialOutcome, USUAL_LIMITS, withLimits, type CodeConfigValue, type MachineLimits } from './config.ts';

const props = defineProps<ConfigViewOf<typeof code>>();

/** Whether nothing was saved yet (the draft handed back on mount doesn't change that). */
const firstRun = props.config === undefined;
const config = computed((): CodeConfigValue => props.config ?? EMPTY_CONFIG);

// ── problems: ours in words; a field shows the config type's where we say nothing ──
const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => codeProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

// ── the machine's limits: what an empty field keeps ──
const machine = ref<MachineLimits>(USUAL_LIMITS);
onMounted(async () => {
  try { machine.value = await props.system.send.program_defaults({}).result; } catch { /* the usual limits stay shown */ }
  // a first run's empty config is already valid: hand it to the page, so Save keeps it
  if (props.config === undefined) { props.change(EMPTY_CONFIG); }
});

function limits(patch: Partial<NonNullable<CodeConfigValue['limits']>>): void {
  props.change(withLimits(config.value, patch));
}

async function trial(): Promise<CheckOutcome> {
  return trialOutcome(await props.system.send.try_program({ limits: config.value.limits ?? {} }).result);
}
</script>

<template>
  <ConfigPage :problems="own" testid="code-config">
    <ConfigStart
      v-if="firstRun" title="Start here: nothing to set up" icon="code"
      body="code writes small programs when the chat asks for a calculation, and keeps each as a fn to run again. It works as soon as it is installed: Save to keep this machine’s usual limits, or set your own below first."
    />

    <ConfigSection title="How far a program may go" about="A code fn that runs too long or calls too many fns is stopped, and the chat is told why." icon="gauge" testid="code-limits">
      <ConfigNumber
        :model-value="config.limits?.timeout" label="A run may take" help="Fn calls included." kind="duration"
        :fallback="machine.timeout" :min="100" :problem="at('limits.timeout')" testid="code-timeout" @update:model-value="limits({ timeout: $event })"
      />
      <ConfigNumber
        :model-value="config.limits?.maxCalls" label="Fn calls in one run" help="0 lets it call no fn." suffix="calls"
        :fallback="machine.maxCalls" :min="0" :problem="at('limits.maxCalls')" testid="code-max-calls" @update:model-value="limits({ maxCalls: $event })"
      />
      <ConfigCheck :run="trial" label="Run a test program" about="Runs a small sample (a price with tax) within these limits." testid="code-trial" />
      <p class="note">Very long or tangled programs are refused when they are written (a complexity over {{ machine.maxComplexity }}, set on the machine by FNLOOM_PROGRAM_MAX_COMPLEXITY).</p>
    </ConfigSection>
  </ConfigPage>
</template>

<style scoped>
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
