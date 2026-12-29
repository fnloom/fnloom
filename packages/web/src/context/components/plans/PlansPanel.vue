<script setup lang="ts">
/**
 * The Context page's Plans tab: every plan (each a run of `hub/plan`), newest first, with its counts; one still
 * being made says so. Open shows the plan modal; planning deeper from here starts a chat where `hub/plan_expand`
 * runs, so its progress shows on a card.
 */
import type { QualifiedName, RunId } from '@fnloom/core';
import { HUB_FNS } from '../../../chat/logic/hub-fns.ts';
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import LoadState from '../../../admin/components/LoadState.vue';
import { openChat } from '../../../chat/state/open-chat.ts';
import { useStores } from '../../../state/stores.ts';
import { relativeTime, UiBadge, UiButton } from '../../../ui/index.ts';
import { countsFacts } from '../../logic/plans.ts';
import PlanDialog from './PlanDialog.vue';

const props = defineProps<{ now: number }>();
const { context, chat, toasts } = useStores();
const plans = context.plans;
const router = useRouter();
const opened = ref<RunId | undefined>(undefined);
const dialogOpen = computed({ get: () => opened.value !== undefined, set: (isOpen) => { if (!isOpen) opened.value = undefined; } });

onMounted(() => { void plans.loadList(); });
const items = computed(() => plans.list.value.value?.items ?? []);

async function deeper(under: QualifiedName | undefined, model?: string): Promise<void> {
  const run = opened.value;
  if (run === undefined) return;
  opened.value = undefined;
  try {
    await openChat({ chat, push: (to) => router.push(to) }, { title: 'Plan deeper', run: { fn: HUB_FNS.plan_expand, args: { run, ...(under === undefined ? {} : { under }), ...(model === undefined ? {} : { model }) } } });
  } catch (error) {
    toasts.error("Couldn't plan deeper", error instanceof Error ? error.message : undefined);
  }
}
</script>

<template>
  <div class="plans" data-testid="plans-panel">
    <LoadState
      :loading="plans.list.loading.value && plans.list.value.value === undefined" :problem="plans.list.problem.value" :ready="plans.list.value.value !== undefined"
      :empty="items.length === 0" empty-title="No plans yet" empty-body="“New plan” turns a request into the questions it needs answered, with their options; agents can make one in a chat too."
      empty-icon="tree" @retry="plans.loadList()"
    >
      <ul class="list" data-testid="plans-list">
        <li v-for="item in items" :key="item.run" class="row" data-testid="plan-row" :data-run="item.run">
          <div class="text">
            <p class="description">{{ item.description }}</p>
            <p class="facts">
              <UiBadge v-if="item.running" tone="accent" dot live>Planning</UiBadge>
              <template v-else>
                <span v-for="fact in countsFacts(item.counts)" :key="fact">{{ fact }}</span>
              </template>
              <span class="when">{{ relativeTime(item.updatedAt, props.now) }}</span>
            </p>
          </div>
          <UiButton size="sm" :disabled="item.running" data-testid="plan-row-open" @click="opened = item.run">Open</UiButton>
        </li>
      </ul>
    </LoadState>
    <PlanDialog v-if="opened" v-model:open="dialogOpen" :run="opened" @deeper="deeper" />
  </div>
</template>

<style scoped>
.list { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-sm); list-style: none; overflow: hidden; }
.row { display: flex; align-items: center; gap: var(--space-3); min-width: 0; padding: var(--space-3) var(--space-4); }
.row + .row { border-top: 1px solid var(--border); }
.text { flex: 1; min-width: 0; display: grid; gap: var(--space-1); }
.description { margin: 0; font-weight: var(--weight-medium); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.facts { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.when { color: var(--text-faint); }
</style>
