<script setup lang="ts">
/**
 * The Context page's "New plan": a dialog for what is to be planned, then a new chat where `hub/plan` runs as the
 * person's own run, so its progress and its card (answered · open · decisions to make now) show there. The model that
 * writes its questions is the Plan role's unless the person picks another (`PlanModelField`).
 */
import { ContextPlanArgs } from '@fnloom/core';
import { HUB_FNS } from '../../../chat/logic/hub-fns.ts';
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { openChat } from '../../../chat/state/open-chat.ts';
import { useStores } from '../../../state/stores.ts';
import { UiButton, UiDialog, UiTextarea } from '../../../ui/index.ts';
import PlanModelField from './PlanModelField.vue';

const { chat, toasts } = useStores();
const router = useRouter();
const open = ref(false);
const description = ref('');
/** The model picked for it ('' for the Plan role's). */
const model = ref('');
const busy = ref(false);
const valid = computed(() => ContextPlanArgs.safeParse({ description: description.value }).success);

async function start(): Promise<void> {
  if (!valid.value) return;
  busy.value = true;
  try {
    const words = description.value.trim();
    await openChat({ chat, push: (to) => router.push(to) }, { title: `Plan: ${words.split('\n')[0]?.slice(0, 60) ?? 'a plan'}`, run: { fn: HUB_FNS.plan, args: { description: words, ...(model.value === '' ? {} : { model: model.value }) } } });
    open.value = false;
    description.value = '';
    model.value = '';
  } catch (error) {
    toasts.error("Couldn't start the plan", error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <UiButton icon="tree" data-testid="context-new-plan" @click="open = true">New plan</UiButton>
  <UiDialog
    v-model:open="open" title="New plan" width="560px" data-testid="new-plan-dialog"
    description="Say what is to be planned. The hub lists the questions it needs answered, with their options and what each option leads to; you answer them on the plan's card."
  >
    <div class="new-plan">
      <UiTextarea
        v-model="description" label="What is to be planned" placeholder="What you want to do, what exists already, and any limits" :rows="4" :max-rows="12" required
        data-testid="new-plan-description" @keydown.ctrl.enter="start" @keydown.meta.enter="start"
      />
      <PlanModelField v-model="model" fallback="The Plan role's model" testid="new-plan-model" />
    </div>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" icon="tree" :disabled="!valid" :loading="busy" data-testid="new-plan-start" @click="start">Plan it</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.new-plan { display: grid; gap: var(--space-3); min-width: 0; }
</style>
