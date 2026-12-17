<script setup lang="ts">
/**
 * The result renderer of `hub/ctx_plan_expand`: the plan it grew (the same plan as its `hub/ctx_plan` card, which
 * redraws with it), with Open and Plan deeper on that plan.
 */
import { ContextPlanView, type QualifiedName } from '@fnloom/core';
import type { hub, ResultViewOf } from '@fnloom/sdk';
import { computed } from 'vue';
import PlanCardBody from './PlanCardBody.vue';

const props = defineProps<ResultViewOf<typeof hub, 'ctx_plan_expand'>>();
const view = computed(() => ContextPlanView.safeParse(props.result));
const lead = computed(() => (props.args.replan === true ? 'Re-planned' : 'Planned deeper'));

function deeper(under: QualifiedName | undefined, model?: string): void {
  if (!view.value.success) return;
  void props.system.run.ctx_plan_expand({ run: view.value.data.run, ...(under === undefined ? {} : { under }), ...(model === undefined ? {} : { model }) });
}
</script>

<template>
  <PlanCardBody v-if="view.success" :plan-run="view.data.run" :plan="view.data.plan" :lead="lead" @deeper="deeper" />
</template>
