<script setup lang="ts">
/** A text field as a config row (`v-model` is the text): a name, a URL, a command. `mono` draws it as code. */
import { useConfigParts } from './config-parts.ts';
import ConfigField from './ConfigField.vue';

withDefaults(defineProps<{ label: string; help?: string; problem?: string; placeholder?: string; required?: boolean; mono?: boolean; type?: 'text' | 'url' | 'email'; testid?: string }>(), {
  help: '', problem: '', placeholder: '', required: false, mono: false, type: 'text', testid: 'config-text',
});
const text = defineModel<string>({ required: true });
const { Input } = useConfigParts();
</script>

<template>
  <ConfigField :label="label" :help="help" :required="required" :testid="testid">
    <component :is="Input" v-model="text" :class="{ mono }" :label="label" hide-label :type="type" :placeholder="placeholder" :error="problem" :required="required" autocomplete="off" />
  </ConfigField>
</template>

<style scoped>
.mono :deep(input) { font-family: var(--mono); font-size: var(--text-sm); }
</style>
