<script setup lang="ts">
/**
 * The confirm before disconnecting an account that sources use (`disconnect.ts`): the account, the sources that sign
 * in with it (by name), that they pause until the person signs in again, and "Disconnect" to go ahead.
 */
import { computed } from 'vue';
import { UiButton, UiDialog, UiIcon } from '../ui/index.ts';
import { disconnectWords, type DisconnectAsk } from './disconnect.ts';
import { accountTitle } from './logic.ts';

const props = withDefaults(defineProps<{ asked: DisconnectAsk | undefined; busy?: boolean }>(), { busy: false });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ confirm: [] }>();

const title = computed(() => (props.asked === undefined ? 'Disconnect?' : `Disconnect ${accountTitle(props.asked.connection)}?`));
</script>

<template>
  <UiDialog v-model:open="open" :title="title" role="alertdialog" width="440px" data-testid="disconnect-warning">
    <template v-if="asked !== undefined">
      <p class="body">{{ disconnectWords(asked) }}</p>
      <ul class="sources" data-testid="disconnect-warning-sources">
        <li v-for="source in asked.sources" :key="source.id"><UiIcon name="folder" :size="14" /><span class="name">{{ source.name }}</span></li>
      </ul>
    </template>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton variant="danger" :loading="busy" data-testid="disconnect-warning-confirm" @click="emit('confirm')">Disconnect</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.body { margin: 0 0 var(--space-3); color: var(--text-dim); }
.sources { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.sources li { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.name { overflow-wrap: anywhere; }
</style>
