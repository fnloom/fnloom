<script setup lang="ts">
/**
 * The design page's limits: a limit that stopped something, as the person who may change it sees it (with the range
 * up to the admin's ceiling in its dialog) and as someone who may not (who can, and Request more), and the status
 * bar's turn limits warning near a running turn's steps.
 */
import { limitHit } from '@fnloom/core';
import { ref } from 'vue';
import LimitDialog from '../../chat/components/limits/LimitDialog.vue';
import LimitNotice from '../../chat/components/limits/LimitNotice.vue';
import TurnLimitsChip from '../../chat/components/limits/TurnLimitsChip.vue';
import { UiButton, UiCard } from '../../ui/index.ts';

const turnTime = { ...limitHit('turn-time', 600_000, { where: { place: 'turn' } }), max: 7_200_000 };
const budget = limitHit('budget', 5, { where: { place: 'admin-limits', budget: 'bgt_team' } });
const dialog = ref(false);
</script>

<template>
  <UiCard title="Limits" data-testid="design-limits">
    <div class="stack">
      <div data-testid="design-limit-permitted"><LimitNotice :limit="turnTime" may-change /></div>
      <UiButton size="sm" variant="ghost" data-testid="design-limit-range" @click="dialog = true">Change limit (with its range)</UiButton>
      <LimitDialog v-model:open="dialog" :limit="turnTime" />
      <div data-testid="design-limit-not-permitted"><LimitNotice :limit="turnTime" :may-change="false" /></div>
      <div data-testid="design-limit-admin-only"><LimitNotice :limit="budget" :may-change="false" /></div>
      <div class="bar" data-testid="design-limit-warning">
        <TurnLimitsChip :limits="{ cost: 0.5, time: 600_000, steps: 24 }" running :started-at="0" :now="120_000" :spent="0.1" :steps="21" />
        <TurnLimitsChip :limits="{ cost: 0.5, time: 600_000, steps: 24 }" running :started-at="0" :now="510_000" :spent="0.1" :steps="3" />
      </div>
    </div>
  </UiCard>
</template>

<style scoped>
.stack { display: grid; gap: var(--space-3); }
.bar { display: flex; flex-wrap: wrap; gap: var(--space-3); }
</style>
