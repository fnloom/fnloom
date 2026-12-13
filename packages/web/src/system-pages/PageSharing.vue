<script setup lang="ts">
/**
 * The sharing card a system page draws (`SharedComponents.Sharing`, `SharingProps`): who may see and use one of the
 * person's saved fns, the app's own card. A name that isn't a fn's shows nothing.
 */
import { QualifiedName } from '@fnloom/core';
import type { SharingProps } from '@fnloom/sdk';
import { computed } from 'vue';
import AccessControl from '../components/access/AccessControl.vue';

const props = withDefaults(defineProps<SharingProps>(), { title: 'Sharing', label: 'Who can use it' });
const fn = computed(() => { const parsed = QualifiedName.safeParse(props.fn); return parsed.success ? parsed.data : undefined; });
</script>

<template>
  <AccessControl v-if="fn" :target="{ kind: 'fn', fn }" :title="title" :label="label" />
</template>
