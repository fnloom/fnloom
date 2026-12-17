<script setup lang="ts">
/**
 * The result renderer of `hub/ctx_plan`: its run's saved result is the plan, which answering and planning deeper
 * change (the chat reads the run again then), so the card always shows the plan as it is now. Plan deeper runs
 * `hub/ctx_plan_expand` in the chat.
 */
import { ContextPlan, type QualifiedName } from '@fnloom/core';
import type { hub, ResultViewOf } from '@fnloom/sdk';
import { computed } from 'vue';
import PlanCardBody from './PlanCardBody.vue';

const props = defineProps<ResultViewOf<typeof hub, 'ctx_plan'>>();
const plan = computed(() => ContextPlan.safeParse(props.result));

function deeper(under: QualifiedName | undefined, model?: string): void {
  void props.system.run.ctx_plan_expand({ run: props.run, ...(under === undefined ? {} : { under }), ...(model === undefined ? {} : { model }) });
}
</script>

<template>
  <PlanCardBody v-if="plan.success" :plan-run="run" :plan="plan.data" @deeper="deeper" />
</template>
