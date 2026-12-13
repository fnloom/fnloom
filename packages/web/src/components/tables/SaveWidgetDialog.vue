<script setup lang="ts">
/**
 * "Save as widget" from a result's 3-dot menu: the widget's name, suggested from the result's title or fn and open to
 * change, then Save. While the save waits for the person's approval it says where to give it; a problem stays in the
 * dialog so the name can be changed and tried again.
 */
import { ref, watch } from 'vue';
import { UiBanner, UiButton, UiDialog, UiInput } from '../../ui/index.ts';

const props = withDefaults(defineProps<{
  /** The name offered. */
  suggested: string;
  /** What it draws from ("hub/data.tasks_per_state"), said under the name. */
  source: string;
  busy?: boolean;
  /** Where an approval is given, while the save waits for one; empty while it doesn't. */
  waiting?: string;
  problem?: string;
}>(), { busy: false, waiting: '', problem: '' });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ save: [title: string] }>();

const title = ref(props.suggested);
// each opening starts from the name offered
watch(open, (on) => { if (on) { title.value = props.suggested; } });

function save(): void {
  const named = title.value.trim();
  if (named !== '' && !props.busy) { emit('save', named); }
}
</script>

<template>
  <UiDialog v-model:open="open" title="Save as widget" :description="`Keep this result as a widget you can open again. It reads ${source} with the values this run used.`" width="440px">
    <form class="form" data-testid="save-widget-form" @submit.prevent="save">
      <UiInput v-model="title" label="Name" placeholder="Tasks per state" data-testid="save-widget-name" />
      <p v-if="waiting !== ''" class="waiting" role="status" data-testid="save-widget-waiting">{{ waiting }}</p>
      <UiBanner v-if="problem !== ''" tone="danger" data-testid="save-widget-problem">{{ problem }}</UiBanner>
    </form>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" icon="grid" :loading="busy" :disabled="title.trim() === ''" data-testid="save-widget-save" @click="save">Save</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); }
.waiting { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
