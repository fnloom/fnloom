<script setup lang="ts">
/**
 * The people picker a system's admin parts draw with (`AppPartComponents.People`, a config page's `ConfigPeople`): the
 * app's own picker over the hub's people and groups as Admin › People lists them (the admin's `actors`, fetched once),
 * searched by name; the values stay actor ids. Without the app's stores (a test of a part alone) it offers nobody, and
 * each chip shows its id.
 */
import type { PeoplePickerProps } from '@fnloom/sdk';
import { computed } from 'vue';
import { useStoresIfAny } from '../state/stores.ts';
import UiPicker from '../ui/UiPicker.vue';
import { listSource } from '../ui/picker.ts';

const props = withDefaults(defineProps<Omit<PeoplePickerProps, 'modelValue'>>(), {
  kinds: () => ['person', 'group'], placeholder: 'Search people and groups', hint: '', error: '', hideLabel: false, testid: '',
});
const model = defineModel<readonly string[]>({ required: true });
const stores = useStoresIfAny();
const source = computed(() => stores?.admin.actors.pickSource(props.kinds) ?? listSource([]));
</script>

<template>
  <UiPicker
    v-model="model" :source="source" :label="label" :hide-label="hideLabel" :placeholder="placeholder" :hint="hint" :error="error" :max="max" :code="false" :testid="testid"
  />
</template>
