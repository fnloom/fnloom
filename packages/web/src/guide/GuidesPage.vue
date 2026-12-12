<script setup lang="ts">
/**
 * Guides (`/guides`): the Setup guide with how far this hub is, then every topic tour this person sees, each with what it
 * covers, how many steps and whether they finished it. Tours start here, or from the **?** on the pages they cover.
 */
import { computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import AppPage from '../app/AppPage.vue';
import { links } from '../app/routes.ts';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiButton, UiCard, UiIcon } from '../ui/index.ts';
import { stepsFor, toursFor, tourStatus } from './logic/tours.ts';
import type { GuideTourId } from '@fnloom/core';

const { guide, session } = useStores();
const router = useRouter();
const admin = computed(() => session.user.value?.role === 'admin');
const tours = computed(() => toursFor(admin.value).map((tour) => ({ tour, steps: stepsFor(tour, admin.value).length, status: tourStatus(guide.progress.value, tour.id) })));
const overall = guide.overall;

onMounted(() => { void guide.load(); });

/** Start a tour, from where it was left when it wasn't finished. */
function start(id: GuideTourId): void {
  const kept = guide.progress.value?.tours?.[id];
  guide.startTour(id, kept !== undefined && !kept.done ? kept.step : 0);
}

async function openGuide(): Promise<void> {
  if (guide.promptShown.value) { void guide.dismissPrompt(); }
  await router.push(links.setupGuide());
}
</script>

<template>
  <AppPage title="Guides" description="How fnloom works, one part at a time: set your hub up, then take a tour of any part.">
    <UiCard class="setup" data-testid="guides-setup">
      <div class="setup-row">
        <span class="mark" aria-hidden="true"><UiIcon name="sparkles" :size="22" /></span>
        <div class="setup-text">
          <h2 class="setup-title">Setup guide</h2>
          <p class="dim">Systems, models, search, context, fns and connections: what each is, where your hub stands, and what to do next. Run it again any time.</p>
          <p v-if="overall" class="count" data-testid="guides-setup-progress">{{ overall.done }} of {{ overall.total }} steps done</p>
          <p v-else-if="guide.facts.problem.value" class="dim">{{ guide.facts.problem.value }}</p>
        </div>
        <UiButton variant="primary" icon-right="arrow-right" data-testid="guides-open-setup" @click="openGuide">{{ overall && overall.done > 0 ? 'Continue' : 'Start' }}</UiButton>
      </div>
      <div v-if="overall" class="bar" role="progressbar" :aria-valuenow="overall.done" aria-valuemin="0" :aria-valuemax="overall.total" aria-label="Setup guide progress">
        <span :style="{ width: `${(overall.done / overall.total) * 100}%` }" />
      </div>
    </UiCard>

    <section class="tours" aria-labelledby="tours-title">
      <h2 id="tours-title" class="section-title">Tours</h2>
      <p class="dim">Short walks over the real pages: each points at the pieces of one part and says how they connect.</p>
      <ul class="grid" data-testid="guides-tours">
        <li v-for="{ tour, steps, status } in tours" :key="tour.id">
          <UiCard class="tour" :data-tour="tour.id" data-testid="guides-tour">
            <div class="tour-head">
              <span class="mark small" aria-hidden="true"><UiIcon :name="tour.icon" :size="18" /></span>
              <h3 class="tour-title">{{ tour.title }}</h3>
            </div>
            <p class="dim">{{ tour.summary }}</p>
            <template #footer>
              <div class="tour-foot">
                <span class="facts">
                  {{ steps }} steps
                  <UiBadge v-if="tour.admin" tone="neutral">Admins</UiBadge>
                  <UiBadge v-if="status === 'done'" tone="ok">Done</UiBadge>
                  <UiBadge v-else-if="status === 'started'" tone="accent">Started</UiBadge>
                </span>
                <UiButton size="sm" :variant="status === 'new' ? 'secondary' : 'ghost'" :icon="status === 'done' ? 'refresh' : 'play'" data-testid="guides-start-tour" @click="start(tour.id)">
                  {{ status === 'done' ? 'Take again' : status === 'started' ? 'Continue' : 'Start' }}
                </UiButton>
              </div>
            </template>
          </UiCard>
        </li>
      </ul>
    </section>
  </AppPage>
</template>

<style scoped>
.setup-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-4); }
.setup-text { flex: 1 1 16rem; min-width: 0; }
.setup-title, .section-title, .tour-title { margin: 0; }
.setup-title { font-size: var(--text-lg, 1.15rem); }
.section-title { font-size: var(--text-md, 1.05rem); }
.tour-title { font-size: var(--text-base, 1rem); }
.mark { display: inline-grid; place-items: center; flex: none; width: 44px; height: 44px; border-radius: var(--radius-lg); background: var(--accent-soft, var(--surface-2)); color: var(--accent); }
.mark.small { width: 32px; height: 32px; border-radius: var(--radius); }
.dim { margin: var(--space-1) 0 0; color: var(--text-dim); font-size: var(--text-sm); }
.count { margin: var(--space-2) 0 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.bar { height: 6px; margin-top: var(--space-4); border-radius: var(--radius-full); background: var(--surface-2); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--accent); border-radius: inherit; transition: width var(--slow) var(--ease); }
.tours { display: grid; gap: var(--space-2); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr)); gap: var(--space-4); margin: var(--space-3) 0 0; padding: 0; list-style: none; }
.grid > li { display: grid; }
.tour-head { display: flex; align-items: center; gap: var(--space-3); }
.tour-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.facts { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--text-dim); font-size: var(--text-xs); }
</style>
