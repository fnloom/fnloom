<script setup lang="ts">
/** A text field as a config row (`v-model` is the text): a name, a URL, a command. `mono` draws it as code. */
import { computed } from 'vue';
import { useConfigParts, useShownProblem } from './config-parts.ts';
import ConfigField from './ConfigField.vue';

const props = withDefaults(defineProps<{ label: string; help?: string; problem?: string; placeholder?: string; required?: boolean; mono?: boolean; type?: 'text' | 'url' | 'email'; testid?: string }>(), {
  help: '', problem: '', placeholder: '', required: false, mono: false, type: 'text', testid: 'config-text',
});
const text = defineModel<string>({ required: true });
const { Input } = useConfigParts();
// on a first run its problem waits until it is typed in, or Save is pressed
const { shown, touch } = useShownProblem(() => props.problem);
const typed = computed({ get: () => text.value, set: (next: string) => { touch(); text.value = next; } });
</script>

<template>
  <ConfigField :label="label" :help="help" :required="required" :testid="testid">
    <component :is="Input" v-model="typed" :class="{ mono }" :label="label" hide-label :type="type" :placeholder="placeholder" :error="shown" :required="required" autocomplete="off" />
  </ConfigField>
</template>

<style scoped>
.mono :deep(input) { font-family: var(--mono); font-size: var(--text-sm); }
</style>
