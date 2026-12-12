<script setup lang="ts">
/**
 * The Setup guide (`/guides/setup/<step>`): the steps down the side (a strip across the top on a phone), each with its
 * state from the hub, and the open step: what it is and how it fits, where this hub stands, the action there or a link
 * to the page that does it (with a chip there leading back), and Back, Skip or Mark as done, Next. Opening it asks
 * the hub again, so a step done elsewhere shows done here. With no step in the address it opens on the first one not
 * done.
 */
import { GUIDE_STEPS, GuideStepId } from '@fnloom/core';
import { computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppPage from '../app/AppPage.vue';
import { links } from '../app/routes.ts';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiIcon, UiMarkdown, UiSkeleton } from '../ui/index.ts';
import StepMap from './components/StepMap.vue';
import StepMeaning from './components/StepMeaning.vue';
import StepSystems from './components/StepSystems.vue';
import StepTry from './components/StepTry.vue';
import { markOf, nextStep, previousStep, STATUS_LOOK, stepAbout, stepOf, STEPS } from './logic/steps.ts';

const { guide, session } = useStores();
const route = useRoute();
const router = useRouter();
const admin = computed(() => session.user.value?.role === 'admin');

/** The step in the address, if it names one. */
const named = computed(() => { const parsed = GuideStepId.safeParse(route.params['step']); return parsed.success ? parsed.data : undefined; });
const current = computed(() => named.value ?? guide.firstStep.value);
const step = computed(() => stepOf(current.value));
const state = computed(() => guide.states.value?.get(current.value));
const look = computed(() => (state.value === undefined ? undefined : STATUS_LOOK[state.value.status]));
const mark = computed(() => markOf(guide.progress.value, current.value));
const number = computed(() => GUIDE_STEPS.indexOf(current.value) + 1);
const facts = computed(() => guide.facts.value.value);
const about = computed(() => stepAbout(step.value, facts.value).join('\n\n'));

onMounted(async () => {
  await guide.load();
  // opened without a step: the first one not done, in the address so Back returns here
  if (named.value === undefined) { void router.replace(links.setupGuide(guide.firstStep.value)); }
});
// each step opened asks the hub again (quietly), so what was done elsewhere shows
watch(named, (now, before) => { if (now !== undefined && before !== undefined) { void guide.load(true); } });

function go(id: GuideStepId | undefined): void {
  if (id !== undefined) { void router.push(links.setupGuide(id)); }
}

/** Mark this step (done or skipped) and go on; the same mark again takes it off. */
async function markAndGo(next: 'done' | 'skipped'): Promise<void> {
  if (mark.value === next) { await guide.mark(current.value, undefined); return; }
  await guide.mark(current.value, next);
  go(nextStep(current.value));
}

/** Take me there: the step's page, with a chip there leading back. */
async function takeMeThere(): Promise<void> {
  const there = step.value.there;
  if (there === undefined) { return; }
  guide.returnTo.value = current.value;
  await router.push(there.to);
}
</script>

<template>
  <AppPage title="Setup guide" description="fnloom one part at a time: what each is, where your hub stands, and what to do next. Come back any time from Guides.">
    <div class="layout">
      <nav class="rail" aria-label="Setup guide steps">
        <ol class="steps" data-testid="guide-steps">
          <li v-for="(one, index) in STEPS" :key="one.id">
            <RouterLink
              :to="links.setupGuide(one.id)" class="step" :class="{ on: one.id === current }" :aria-current="one.id === current ? 'step' : undefined"
              data-testid="guide-step" :data-step="one.id" :data-status="guide.states.value?.get(one.id)?.status ?? ''"
            >
              <span class="dot" :data-tone="guide.states.value ? STATUS_LOOK[guide.states.value.get(one.id)?.status ?? 'todo'].tone : 'neutral'" aria-hidden="true">
                <UiIcon v-if="guide.states.value?.get(one.id)?.status === 'done'" name="check" :size="14" />
                <UiIcon v-else-if="guide.states.value?.get(one.id)?.status === 'attention'" name="warning" :size="14" />
                <span v-else>{{ index + 1 }}</span>
              </span>
              <span class="step-text">
                <span class="step-title">{{ one.title }}</span>
                <span class="step-status">{{ guide.states.value ? STATUS_LOOK[guide.states.value.get(one.id)?.status ?? 'todo'].label : '' }}</span>
              </span>
            </RouterLink>
          </li>
        </ol>
        <p v-if="guide.overall.value" class="overall" data-testid="guide-overall">{{ guide.overall.value.done }} of {{ guide.overall.value.total }} done</p>
      </nav>

      <article class="panel" :data-step="current" data-testid="guide-panel" aria-labelledby="guide-step-title">
        <header class="panel-head">
          <span class="mark" aria-hidden="true"><UiIcon :name="step.icon" :size="22" /></span>
          <div class="titles">
            <p class="count">Step {{ number }} of {{ GUIDE_STEPS.length }}</p>
            <h2 id="guide-step-title" class="title">{{ step.title }}</h2>
            <p class="headline">{{ step.headline }}</p>
          </div>
        </header>

        <div v-if="guide.facts.loading.value && !facts" class="state"><UiSkeleton :lines="1" /></div>
        <UiBanner v-else-if="guide.facts.problem.value" tone="danger" icon="error">{{ guide.facts.problem.value }}</UiBanner>
        <div v-else-if="state && look" class="state" data-testid="guide-state" :data-status="state.status">
          <UiBadge :tone="look.tone"><UiIcon :name="look.icon" :size="14" /> {{ look.label }}</UiBadge>
          <span v-if="state.summary" class="summary">{{ state.summary }}</span>
        </div>

        <div class="about"><UiMarkdown :source="about" /></div>

        <UiBanner v-if="step.admin && !admin" tone="neutral" icon="shield" data-testid="guide-admin-note">
          Your admin sets this up for everyone on the hub. It shows here so you know how it works and whether it is ready.
        </UiBanner>
        <template v-else>
          <StepSystems v-if="current === 'systems' && facts" />
          <dl v-else-if="current === 'models' && facts" class="facts" data-testid="guide-models">
            <dt>Providers</dt><dd>{{ facts.models.providers ?? 0 }}</dd>
            <dt>Models to choose from</dt><dd>{{ facts.models.models ?? 0 }}</dd>
            <dt>Chat model</dt><dd>{{ facts.models.chatRole ? 'Chosen under Roles' : 'The hub’s default (pick one under Roles)' }}</dd>
          </dl>
          <StepMeaning v-else-if="current === 'meaning'" />
          <div v-else-if="current === 'context'" class="links">
            <RouterLink :to="links.context({ tab: 'sources' })" class="link" data-testid="guide-context-sources" @click="guide.returnTo.value = 'context'">Add a source: a folder, a zip or files</RouterLink>
            <RouterLink :to="links.context({ remember: '1' })" class="link" @click="guide.returnTo.value = 'context'">Remember something</RouterLink>
            <button type="button" class="link button-link" data-testid="guide-tour-context" @click="guide.startTour('context')">Take the Context tour</button>
          </div>
          <div v-else-if="current === 'fns'" class="links">
            <RouterLink :to="links.myFns()" class="link">My fns</RouterLink>
            <RouterLink v-if="admin" :to="links.fns()" class="link">Every fn on the hub</RouterLink>
            <button type="button" class="link button-link" @click="guide.startTour('approvals')">Take the Approvals and rules tour</button>
          </div>
          <StepMap v-else-if="current === 'map'" :admin="admin" />
          <StepTry v-else-if="current === 'try'" />
        </template>

        <footer class="foot">
          <UiButton variant="ghost" icon="chevron-left" :disabled="previousStep(current) === undefined" data-testid="guide-back" @click="go(previousStep(current))">Back</UiButton>
          <div class="foot-main">
            <UiButton v-if="step.there && !(step.admin && !admin)" variant="secondary" icon-right="arrow-up-right" data-testid="guide-there" @click="takeMeThere">{{ step.there.label }}</UiButton>
            <UiButton
              v-if="step.explains" :variant="mark === 'done' ? 'ghost' : 'secondary'" :icon="mark === 'done' ? 'undo' : 'check'" data-testid="guide-mark-done" @click="markAndGo('done')"
            >
              {{ mark === 'done' ? 'Mark as not done' : 'Mark as done' }}
            </UiButton>
            <UiButton
              v-else-if="state?.status !== 'done'" variant="ghost" :icon="mark === 'skipped' ? 'undo' : undefined" data-testid="guide-skip" @click="markAndGo('skipped')"
            >
              {{ mark === 'skipped' ? 'Undo skip' : 'Skip for now' }}
            </UiButton>
            <UiButton v-if="nextStep(current)" variant="primary" icon-right="arrow-right" data-testid="guide-next" @click="go(nextStep(current))">Next</UiButton>
            <UiButton v-else variant="primary" icon-right="check" data-testid="guide-finish" @click="router.push(links.guides())">Done: see the tours</UiButton>
          </div>
        </footer>
      </article>
    </div>
  </AppPage>
</template>

<style scoped>
.layout { display: grid; grid-template-columns: 15rem minmax(0, 1fr); gap: var(--space-5); align-items: start; }
.rail { position: sticky; top: var(--space-4); display: grid; gap: var(--space-3); }
.steps { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.step { display: flex; align-items: center; gap: var(--space-3); padding: var(--space-2); border-radius: var(--radius); color: var(--text); text-decoration: none; }
.step:hover { background: var(--surface-2); }
.step.on { background: var(--accent-soft); }
.dot {
  display: inline-grid; place-items: center; flex: none; width: 26px; height: 26px; border-radius: var(--radius-full); border: 1px solid var(--border-strong);
  color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-medium); background: var(--surface);
}
.dot[data-tone='ok'] { background: var(--ok); border-color: var(--ok); color: var(--on-accent); }
.dot[data-tone='warn'] { background: var(--warn-soft); border-color: var(--warn); color: var(--warn); }
.dot[data-tone='accent'] { border-color: var(--accent); color: var(--accent); }
.step-text { display: grid; min-width: 0; }
.step-title { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.step-status { color: var(--text-dim); font-size: var(--text-xs); }
.overall { margin: 0; padding: 0 var(--space-2); color: var(--text-dim); font-size: var(--text-sm); }
.panel { display: grid; gap: var(--space-4); min-width: 0; padding: var(--space-5); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.panel-head { display: flex; align-items: flex-start; gap: var(--space-4); }
.mark { display: inline-grid; place-items: center; flex: none; width: 44px; height: 44px; border-radius: var(--radius-lg); background: var(--accent-soft); color: var(--accent); }
.titles { min-width: 0; }
.count { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.title { margin: 0; font-size: var(--text-xl); }
.headline { margin: var(--space-1) 0 0; color: var(--text-dim); }
.state { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.summary { font-size: var(--text-sm); overflow-wrap: anywhere; }
.about { max-width: var(--readable); }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; font-size: var(--text-sm); }
.facts dt { color: var(--text-dim); }
.facts dd { margin: 0; }
.links { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-5); }
.link { color: var(--accent); font-size: var(--text-sm); text-decoration: none; }
.link:hover { text-decoration: underline; }
.button-link { padding: 0; border: 0; background: none; font: inherit; font-size: var(--text-sm); cursor: pointer; }
.foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); padding-top: var(--space-4); border-top: 1px solid var(--border); }
.foot-main { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
@media (max-width: 899px) {
  .layout { grid-template-columns: minmax(0, 1fr); }
  .rail { position: static; }
  .steps { display: flex; gap: var(--space-1); overflow-x: auto; padding-bottom: var(--space-1); scrollbar-width: thin; }
  .step { flex-direction: column; gap: var(--space-1); min-width: 4.5rem; text-align: center; }
  .step-status { display: none; }
  .step-title { font-size: var(--text-xs); }
  .panel { padding: var(--space-4); }
}
</style>
