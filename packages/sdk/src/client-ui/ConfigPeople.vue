<script setup lang="ts">
/**
 * People and groups as a config row: the hub's people and groups searched by name, each picked one a chip with their
 * name; the config keeps their ids (`act_…`), as before. `kinds` says which it offers (people and groups by default),
 * `max` 1 picks one person (`v-model` is still a list: one id, or none). Drawn with the app's people picker
 * (`AppPartComponents.People`), which lists the hub's people as admins see them: a config page is an admin page.
 */
import { computed } from 'vue';
import ConfigField from './ConfigField.vue';
import { useConfigParts } from './config-parts.ts';

const props = withDefaults(defineProps<{
  label: string; help?: string; problem?: string; required?: boolean; kinds?: readonly ('person' | 'group')[]; max?: number | undefined; placeholder?: string; testid?: string;
}>(), { help: '', problem: '', required: false, kinds: () => ['person', 'group'], max: undefined, placeholder: '', testid: 'config-people' });
const model = defineModel<readonly string[]>({ required: true });
const { People } = useConfigParts();

const words = computed(() => {
  if (props.placeholder !== '') { return props.placeholder; }
  const person = props.kinds.includes('person');
  const group = props.kinds.includes('group');
  return person && group ? 'Search people and groups' : group ? 'Search groups' : props.max === 1 ? 'Search for a person' : 'Search people';
});
</script>

<template>
  <ConfigField :label="label" :help="help" :problem="problem" :required="required" :testid="testid">
    <component
      :is="People" v-model="model" :label="label" hide-label :kinds="kinds" :placeholder="words" :testid="`${testid}-picker`"
      v-bind="max === undefined ? {} : { max }"
    />
  </ConfigField>
</template>
