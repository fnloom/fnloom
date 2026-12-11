<script setup lang="ts">
/**
 * The input config page, drawn with the SDK's config kit: how many questions one form may have, what the system does
 * (quick questions, forms made to fit, saved forms, where answers go) in words, and under Advanced the machine's
 * settings. Everything has a default, so a first run can save as it stands. The page saves; this only hands the draft
 * back with `change`.
 */
import type { ConfigViewOf } from '@fnloom/sdk';
import { ConfigAdvanced, ConfigNumber, ConfigPage, ConfigSection, ConfigStart } from '@fnloom/sdk/client-ui';
import { problemAt, problemsByPath, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { computed, ref, watch } from 'vue';
import { MOST_FIELDS, type input } from '../shared/index.ts';
import { EMPTY_CONFIG, inputProblems, USUAL_FIELDS, type InputConfigValue } from './config.ts';

const props = defineProps<ConfigViewOf<typeof input>>();

const config = computed((): InputConfigValue => props.config ?? EMPTY_CONFIG);
// nothing saved yet: the usual limits are a whole config already, so it can be saved as it stands
const firstRun = props.config === undefined;
if (firstRun) { props.change(EMPTY_CONFIG); }

const typed = ref<ConfigProblems>({});
watch(config, async (value) => { typed.value = problemsByPath(await props.validate(value)); }, { immediate: true });
const own = computed(() => inputProblems(config.value));
const at = (path: string): string => problemAt(own.value, path) || problemAt(typed.value, path);

const maxFields = computed({ get: () => config.value.maxFields, set: (most: number | undefined) => { props.change(most === undefined ? {} : { ...config.value, maxFields: most }); } });
const advancedOpen = ref(false);
</script>

<template>
  <ConfigPage :problems="own" testid="input-config">
    <ConfigStart
      v-if="firstRun" title="Start here: nothing to set up"
      body="Forms in the chat work as they are. You can limit how long one form may be; otherwise just Save."
    />

    <ConfigSection title="Forms" about="How much one form may ask." icon="list" testid="input-forms">
      <ConfigNumber
        v-model="maxFields" label="Most questions in one form" suffix="questions" :fallback="USUAL_FIELDS" :min="1" :max="MOST_FIELDS"
        help="A longer form is refused, and the model is told to ask for less or split it. Shorter forms get filled in." :problem="at('maxFields')" testid="input-max-fields"
      />
    </ConfigSection>

    <ConfigSection title="What it does" about="Nothing to set here: this is how fnloom asks people things." icon="chat" testid="input-about">
      <div>
        <ul class="facts">
          <li><strong>Quick questions</strong>: one line of text, a choice, yes or no, a number or a date, right in the chat.</li>
          <li><strong>Forms made to fit</strong>: when several answers are needed, a form is written for them (by the chat’s model), or a saved one that asks the same is reused.</li>
          <li><strong>Saved forms</strong>: a form people fill in again (a weekly check-in, a bug report) is kept, so the same form comes back next time. Each person’s are their own unless they share them.</li>
          <li><strong>Answers stay in the chat</strong>: a form stores, sends and schedules nothing by itself.</li>
        </ul>
      </div>
    </ConfigSection>

    <ConfigAdvanced v-model:open="advancedOpen" summary="Machine settings, not saved here." testid="input-advanced">
      <p class="note">These are environment settings of the machine the input system runs on. Most people never change them.</p>
      <dl class="env">
        <div><dt>INPUT_MAX_FIELDS</dt><dd>The most questions in a form when this page sets none (default {{ USUAL_FIELDS }}).</dd></div>
        <div><dt>INPUT_NAME_TRIES</dt><dd>How many names a saved form tries (project_details, project_details_2, …) before asking for another (default 10).</dd></div>
      </dl>
    </ConfigAdvanced>
  </ConfigPage>
</template>

<style scoped>
.facts { display: grid; gap: var(--space-2); margin: 0; padding-left: var(--space-5); color: var(--text-dim); font-size: var(--text-sm); }
.facts strong { color: var(--text); font-weight: var(--weight-medium); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.env { display: grid; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.env div { display: grid; gap: 2px; min-width: 0; }
.env dt { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.env dd { margin: 0; color: var(--text-dim); }
</style>
