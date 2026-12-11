<script setup lang="ts">
/**
 * A secret (an API key, a password) as a config row (`v-model` is its text). A secret the hub keeps sealed comes as
 * `SECRET_KEPT` and is never shown: the row says it is set, with Replace and Clear. Typed text is masked, with show and
 * hide; Keep the saved one goes back to the sealed value. Sending `SECRET_KEPT` back keeps the saved secret.
 */
import { computed, ref, watch } from 'vue';
import { SECRET_KEPT, secretState } from './config-kit.ts';
import { useConfigParts, useShownProblem } from './config-parts.ts';
import ConfigField from './ConfigField.vue';

const props = withDefaults(defineProps<{ label: string; help?: string; problem?: string; placeholder?: string; required?: boolean; testid?: string }>(), {
  help: '', problem: '', placeholder: '', required: false, testid: 'config-secret',
});
const secret = defineModel<string | undefined>({ required: true });
const { Input, Button, Badge } = useConfigParts();

/** Whether the hub keeps one for this field (so it can be kept again after Replace). */
const hadKept = ref(secret.value === SECRET_KEPT);
watch(secret, (value) => { if (value === SECRET_KEPT) { hadKept.value = true; } });
const state = computed(() => secretState(secret.value));
// on a first run its problem waits until it is typed in, or Save is pressed
const { shown, touch } = useShownProblem(() => props.problem);
const typed = computed({ get: () => (state.value === 'kept' ? '' : secret.value ?? ''), set: (text: string) => { touch(); secret.value = text; } });
const chip = computed(() => (state.value === 'kept' ? { tone: 'ok' as const, word: 'Set' } : state.value === 'typed' ? { tone: 'accent' as const, word: 'New, unsaved' } : { tone: props.required ? 'warn' as const : 'neutral' as const, word: 'Not set' }));
</script>

<template>
  <ConfigField :label="label" :help="help" :required="required" :testid="testid">
    <div class="state">
      <component :is="Badge" :tone="chip.tone" dot data-testid="secret-state">{{ chip.word }}</component>
      <span v-if="state === 'kept'" class="kept">Saved and sealed: it is never shown again.</span>
    </div>
    <div v-if="state === 'kept'" class="buttons">
      <component :is="Button" size="sm" variant="secondary" icon="edit" data-testid="secret-replace" @click="secret = ''">Replace</component>
      <component :is="Button" size="sm" variant="ghost" icon="trash" data-testid="secret-clear" @click="hadKept = false; secret = ''">Clear</component>
    </div>
    <template v-else>
      <component
        :is="Input" v-model="typed" :label="label" hide-label type="password" revealable autocomplete="off" :placeholder="placeholder === '' ? 'Paste it here' : placeholder"
        :error="shown" :required="required" data-testid="secret-input"
      />
      <component :is="Button" v-if="hadKept" class="keep" size="sm" variant="ghost" icon="undo" data-testid="secret-keep" @click="secret = SECRET_KEPT">Keep the saved one</component>
    </template>
  </ConfigField>
</template>

<style scoped>
.state { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.kept { color: var(--text-dim); font-size: var(--text-sm); }
.buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.keep { justify-self: start; }
</style>
