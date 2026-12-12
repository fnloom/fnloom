/**
 * The Setup guide and the tours (`docs/plans/setup-guide.md`): each step's state follows the hub's facts and the
 * person's marks; every tour step opens a real page and points at an element that is in the app; the store keeps
 * progress and runs a tour; the pages render over the fake stores.
 */
import { GUIDE_STEPS, InstanceName, SystemName, type GuideFacts, type GuideProgress, type MarketplaceListingView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { ROUTES, routes } from '../app/routes.ts';
import { ContextTab } from '../context/logic/context.ts';
import { LimitsTab, ModelsTab } from '../admin/sections.ts';
import { FEATURES } from '../pro/catalog.ts';
import { STORES } from '../state/stores.ts';
import { fakeCaller, fakeStores } from '../test/fakes.ts';
import { PLACES, placesFor } from './logic/places.ts';
import { firstOpenStep, freshHub, guideProgress, guideUntouched, offersLocalMeaning, opensItself, stepAbout, stepOf, STEPS, stepState, stepStates, withMark } from './logic/steps.ts';
import { installStage, readyToGoLive, RECOMMENDED, recommendedListings, stageShare, STAGE_WORDS } from './logic/systems.ts';
import { PAGE_HEAD, stepsFor, TOURS, toursFor, tourStatus, withTourStep } from './logic/tours.ts';
import { GuideStore } from './state/guide.ts';
import { freshFacts, guideSystem, readyFacts } from './test/facts.ts';
import { review } from '../admin/test/review.ts';

const member = (facts: GuideFacts): GuideFacts => ({
  ...facts, admin: false, models: { ready: facts.models.ready }, meaning: { ready: facts.meaning.ready, building: facts.meaning.building }, systems: { live: facts.systems.live },
});

describe('the steps’ state', () => {
  it('reads a fresh hub as all to do, and a set-up hub as all done', () => {
    const fresh = stepStates(freshFacts(), {});
    expect([...fresh.values()].map((state) => state.status)).toEqual(['todo', 'todo', 'todo', 'todo', 'todo', 'todo', 'todo', 'todo', 'todo']);
    expect(firstOpenStep(fresh)).toBe('welcome');
    const ready = stepStates(readyFacts(), { steps: { welcome: { mark: 'done', at: 1 }, map: { mark: 'done', at: 1 } } });
    expect(guideProgress(ready)).toEqual({ done: 9, total: 9, finished: true });
  });

  it('is done because the hub is set up, never only because of a click', () => {
    expect(stepState('models', freshFacts(), { steps: { models: { mark: 'done', at: 1 } } }).status).toBe('todo');
    expect(stepState('models', readyFacts(), {}).status).toBe('done');
    expect(stepState('try', freshFacts({ chats: 1 }), {}).status).toBe('done');
    expect(stepState('context', freshFacts({ context: { sources: 0, mine: 1 } }), {}).summary).toBe('1 of your own item');
  });

  it('says what needs attention, and that wins over a skip', () => {
    const waiting = freshFacts({ systems: { live: 4, installed: [guideSystem('fs'), guideSystem('web', { stage: 'installed' })], pairing: 0 } });
    const systems = stepState('systems', waiting, { steps: { systems: { mark: 'skipped', at: 1 } } });
    expect(systems.status).toBe('attention');
    expect(systems.summary).toContain('1 waits for you');
    expect(stepState('models', freshFacts({ models: { ready: false, providers: 1, models: 0 } }), {}).status).toBe('attention');
    expect(stepState('meaning', freshFacts({ meaning: { ready: false, building: false, problem: 'The model went away.' } }), {})).toEqual({ status: 'attention', summary: 'The model went away.' });
    expect(stepState('meaning', freshFacts({ meaning: { ready: true, building: true } }), {}).status).toBe('working');
  });

  it('counts a system added from the marketplace as done, and the ones every hub starts with as not', () => {
    expect(stepState('systems', freshFacts(), {}).status).toBe('todo');
    expect(stepState('systems', freshFacts(), { steps: { systems: { mark: 'done', at: 1 } } }).status).toBe('done');
    expect(stepState('systems', freshFacts({ systems: { live: 5, installed: [guideSystem('fs'), guideSystem('database')] } }), {}).status).toBe('done');
  });

  it('keeps skips and the explaining steps’ marks, and gives others the admin steps as their admin’s', () => {
    expect(stepState('context', freshFacts(), { steps: { context: { mark: 'skipped', at: 1 } } }).status).toBe('skipped');
    expect(stepState('welcome', freshFacts(), { steps: { welcome: { mark: 'done', at: 1 } } }).status).toBe('done');
    const others = member(freshFacts());
    expect(stepState('models', others, {}).status).toBe('admin');
    expect(stepState('meaning', others, {}).summary).toContain('your admin');
    expect(stepState('systems', member(readyFacts()), {}).status).toBe('done');
    expect(firstOpenStep(stepStates(others, { steps: { welcome: { mark: 'done', at: 1 } } }))).toBe('context');
  });

  it('marks a step and takes the mark off', () => {
    const marked = withMark({}, 'fns', 'done', 5);
    expect(marked.steps?.fns).toEqual({ mark: 'done', at: 5 });
    expect(withMark(marked, 'fns', undefined, 6).steps?.fns).toBeUndefined();
  });

  it('has every step once, in the core’s order, with words to read', () => {
    expect(STEPS.map((step) => step.id)).toEqual([...GUIDE_STEPS]);
    for (const step of STEPS) { expect(step.about.length).toBeGreaterThan(0); }
  });
});

describe('the Search by meaning step', () => {
  it('offers both ways on a hub with a machine, and only a provider’s model on one without', () => {
    const meaning = stepOf('meaning');
    expect(offersLocalMeaning(undefined)).toBe(true);
    expect(offersLocalMeaning(freshFacts())).toBe(true);
    expect(offersLocalMeaning(freshFacts({ meaning: { ready: false, building: false, machine: true } }))).toBe(true);
    expect(stepAbout(meaning, freshFacts())).toEqual(meaning.about);
    const cloud = freshFacts({ meaning: { ready: false, building: false, options: 0, machine: false } });
    expect(offersLocalMeaning(cloud)).toBe(false);
    const said = stepAbout(meaning, cloud);
    expect(said).toHaveLength(meaning.about.length);
    expect(said.at(-1)).toContain('Ollama has nowhere to run');
    expect(said.at(-1)).not.toContain('Set up local search');
    // the other steps say the same anywhere
    expect(stepAbout(stepOf('systems'), cloud)).toEqual(stepOf('systems').about);
  });
});

describe('the systems step', () => {
  it('follows a system from checked to live', () => {
    expect(installStage('checking', undefined)).toBe('checking');
    expect(installStage('installed', undefined)).toBe('connecting');
    expect(installStage('installed', guideSystem('web', { status: 'pairing', stage: undefined }))).toBe('connecting');
    expect(installStage('installed', guideSystem('web', { stage: 'installed' }))).toBe('review');
    expect(installStage(undefined, guideSystem('web', { needsConfig: true, status: 'needs-config' }))).toBe('config');
    expect(installStage(undefined, guideSystem('web'))).toBe('live');
  });

  it('puts fnloom’s own live from the step once it connects; anyone else’s waits for review', () => {
    const waiting = guideSystem('artifacts', { stage: 'installed' });
    // fnloom's own, installed here: going live as soon as it has connected, never waiting for review
    expect(installStage('installed', guideSystem('artifacts', { status: 'pairing', stage: 'installed' }), true)).toBe('connecting');
    expect(installStage('installed', waiting, true)).toBe('going-live');
    expect(installStage('installed', guideSystem('artifacts', { stage: 'installed', status: 'needs-config', needsConfig: true }), true)).toBe('going-live');
    expect(readyToGoLive('installed', waiting, true)).toBe(true);
    expect(installStage('installed', guideSystem('artifacts'), true)).toBe('live');
    expect(installStage('installed', guideSystem('artifacts', { needsConfig: true, status: 'needs-config' }), true)).toBe('config');
    expect(STAGE_WORDS['going-live']).toBe('Going live…');
    expect(stageShare('going-live')).toBe(stageShare('review'));
    // anyone else's, or one this page didn't install, or one it couldn't put live: the admin reviews it
    expect(installStage('installed', waiting, false)).toBe('review');
    expect(readyToGoLive('installed', waiting, false)).toBe(false);
    expect(installStage(undefined, waiting, true)).toBe('review');
    expect(readyToGoLive(undefined, waiting, true)).toBe(false);
    expect(installStage('held', waiting, true)).toBe('review');
    expect(installStage('held', undefined, true)).toBe('connecting');
  });

  it('says fnloom’s own go live here and anyone else’s wait for review', () => {
    const words = stepOf('systems').about.join(' ');
    expect(words).toContain('fnloom’s own systems');
    expect(words).toContain('go live right here');
    expect(words).toContain('A system from anyone else waits for your review');
  });

  it('recommends systems the marketplace lists, in its order', () => {
    const listing = (name: string) => ({
      name: SystemName.parse(name), description: '', verifiedPublisher: false, reviewed: true, categories: [], downloads: 0, runsOn: 'anywhere' as const, source: 'public',
      instances: 0, update: false, install: { type: 'npm' as const, spec: name },
    });
    expect(recommendedListings([listing('database'), listing('crm'), listing('web')]).map(({ listing: one }) => one.name)).toEqual(['web', 'database']);
    expect(RECOMMENDED.filter((pick) => pick.ticked).map((pick) => pick.name)).toEqual(['web', 'artifacts', 'database']);
  });
});

/** Every source file of the app, by path. */
const SOURCES: Record<string, string> = import.meta.glob('../**/*.vue', { query: '?raw', import: 'default', eager: true });
/** Whether a `data-testid` is written in the app's templates. */
function inTheApp(id: string): boolean {
  const literal = `data-testid="${id}"`;
  return Object.entries(SOURCES).some(([at, text]) => !at.includes('/test/') && text.includes(literal));
}
/** The tab values each page with tabs has, by its route's name. */
const TABS: Readonly<Record<string, readonly string[]>> = {
  [ROUTES.limits]: LimitsTab.options, [ROUTES.models]: ModelsTab.options, [ROUTES.context]: ContextTab.options,
};

describe('the tours', () => {
  const router = createRouter({ history: createMemoryHistory(), routes });

  it('have unique ids and steps to show', () => {
    expect(new Set(TOURS.map((tour) => tour.id)).size).toBe(TOURS.length);
    for (const tour of TOURS) { expect(tour.steps.length, tour.id).toBeGreaterThan(1); }
  });

  for (const tour of TOURS) {
    it(`${tour.id}: every step opens a real page and points at an element that is in the app`, () => {
      for (const step of tour.steps) {
        if (step.to !== undefined) {
          const page = router.resolve(step.to);
          expect(page.name, `${tour.id}: ${step.title}`).not.toBe(ROUTES.notFound);
          if (step.target?.startsWith('tab-') === true) {
            expect(TABS[String(page.name)], `${tour.id}: ${step.title} has tabs`).toContain(step.target.slice('tab-'.length));
            continue;
          }
        }
        if (step.target !== undefined && step.target !== PAGE_HEAD) { expect(inTheApp(step.target), `${tour.id}: ${step.title} points at ${step.target}`).toBe(true); }
        if (step.feature !== undefined) { expect(FEATURES.some((feature) => feature.id === step.feature), step.feature).toBe(true); }
      }
    });
  }

  it('leaves admin tours and steps out for everyone else', () => {
    expect(toursFor(false).every((tour) => tour.admin !== true)).toBe(true);
    expect(toursFor(true)).toHaveLength(TOURS.length);
    const people = TOURS.find((tour) => tour.id === 'people');
    expect(people && stepsFor(people, false).every((step) => step.admin !== true)).toBe(true);
  });

  it('keeps how far a tour got', () => {
    const one = withTourStep({}, 'budgets', 2, false, 5);
    expect(tourStatus(one, 'budgets')).toBe('started');
    expect(withTourStep(one, 'budgets', 1, false, 6).tours?.['budgets']?.step).toBe(2);
    expect(tourStatus(withTourStep(one, 'budgets', 7, true, 7), 'budgets')).toBe('done');
    expect(tourStatus(one, 'people')).toBe('new');
  });

  it('every map place is a real page, the admin ones only for admins', () => {
    for (const place of PLACES.flatMap((group) => group.places)) { expect(router.resolve(place.to).name, place.id).not.toBe(ROUTES.notFound); }
    expect(placesFor(false).flatMap((group) => group.places).some((place) => place.admin === true)).toBe(false);
  });
});

describe('the Setup guide opening by itself', () => {
  it('reads a hub as fresh only for an admin, with no provider and nothing beyond the systems every hub starts with', () => {
    expect(freshHub(freshFacts())).toBe(true);
    expect(freshHub(freshFacts({ systems: { live: 7, installed: ['fs', 'input', 'code', 'schedule', 'api', 'google-calendar', 'outlook-calendar'].map((name) => guideSystem(name)), pairing: 0 } }))).toBe(true);
    expect(freshHub(member(freshFacts()))).toBe(false);
    expect(freshHub(readyFacts())).toBe(false);
    expect(freshHub(freshFacts({ models: { ready: false, providers: 1, models: 0, chatRole: false } }))).toBe(false);
    expect(freshHub(freshFacts({ systems: { live: 5, installed: [guideSystem('fs'), guideSystem('web', { stage: 'installed' })], pairing: 0 } }))).toBe(false);
  });

  it('opens for a fresh hub’s admin who never touched the guide, and not once they did', () => {
    expect(opensItself(freshFacts(), {})).toBe(true);
    const touched: GuideProgress[] = [{ promptDismissedAt: 1 }, { steps: { welcome: { mark: 'done', at: 1 } } }, { tours: { budgets: { step: 0, done: false, at: 1 } } }];
    for (const progress of touched) {
      expect(guideUntouched(progress)).toBe(false);
      expect(opensItself(freshFacts(), progress)).toBe(false);
    }
    expect(opensItself(member(freshFacts()), {})).toBe(false);
    expect(opensItself(readyFacts(), {})).toBe(false);
  });

  /** A store over the fakes, with the hub's facts and the person's progress as given. */
  function storeWith(facts: GuideFacts, progress: GuideProgress, admin = true) {
    const fakes = fakeStores({ signedIn: true });
    fakes.api.guide.guideFacts = fakeCaller<'guideFacts'>(() => Promise.resolve(facts));
    fakes.api.guide.myGuide = fakeCaller<'myGuide'>(() => Promise.resolve(progress));
    return { api: fakes.api.guide, guide: new GuideStore(fakes.api.guide, () => admin, () => 7) };
  }

  it('opens once for a fresh hub’s admin, kept as shown so it never opens again', async () => {
    const { api, guide } = storeWith(freshFacts(), {});
    expect(await guide.autoOpen()).toBe(true);
    await flushPromises();
    expect(api.setMyGuide.calls.at(-1)?.[0]).toEqual({ promptDismissedAt: 7 });
    expect(guide.promptShown.value).toBe(false);
    expect(await guide.autoOpen()).toBe(false);
  });

  it('doesn’t open once the card was put away or the guide started', async () => {
    for (const progress of [{ promptDismissedAt: 1 }, { steps: { welcome: { mark: 'done' as const, at: 1 } } }]) {
      const { api, guide } = storeWith(freshFacts(), progress);
      expect(await guide.autoOpen()).toBe(false);
      expect(api.guideFacts.calls).toHaveLength(0);
      expect(api.setMyGuide.calls).toHaveLength(0);
    }
  });

  it('doesn’t open for someone who isn’t an admin (they keep the card), nor on a hub already set up', async () => {
    const member = storeWith(freshFacts({ admin: false }), {}, false);
    expect(await member.guide.autoOpen()).toBe(false);
    expect(member.api.guideFacts.calls).toHaveLength(0);
    await member.guide.loadProgress();
    expect(member.guide.promptShown.value).toBe(true);
    const ready = storeWith(readyFacts(), {});
    expect(await ready.guide.autoOpen()).toBe(false);
    expect(ready.api.setMyGuide.calls).toHaveLength(0);
  });
});

describe('the guide store', () => {
  it('loads the facts and progress, marks steps, and runs a tour while keeping its progress', async () => {
    const fakes = fakeStores({ signedIn: true });
    fakes.api.guide.myGuide = fakeCaller<'myGuide'>(() => Promise.resolve({}));
    const guide = new GuideStore(fakes.api.guide, () => true, () => 9);
    await guide.load();
    expect(guide.overall.value).toEqual({ done: 0, total: 9, finished: false });
    expect(guide.promptShown.value).toBe(true);
    await guide.mark('welcome', 'done');
    expect(guide.states.value?.get('welcome')?.status).toBe('done');
    expect(fakes.api.guide.setMyGuide.calls.at(-1)?.[0]).toEqual({ steps: { welcome: { mark: 'done', at: 9 } } });
    await guide.dismissPrompt();
    expect(guide.promptShown.value).toBe(false);

    expect(guide.startTour('nope')).toBe(false);
    expect(guide.startTour('budgets')).toBe(true);
    expect(guide.active.value?.index).toBe(0);
    guide.next();
    guide.next();
    guide.back();
    expect(guide.active.value?.index).toBe(1);
    expect(guide.progress.value?.tours?.['budgets']).toEqual({ step: 2, done: false, at: 9 });
    const last = (guide.active.value?.steps.length ?? 0) - 1;
    guide.startTour('budgets', last);
    expect(guide.progress.value?.tours?.['budgets']?.done).toBe(true);
    guide.next();
    expect(guide.active.value).toBeUndefined();
  });

  it('starts no admin tour for someone who isn’t an admin', () => {
    const guide = new GuideStore(fakeStores().api.guide, () => false);
    expect(guide.startTour('budgets')).toBe(false);
    expect(guide.startTour('context')).toBe(true);
  });
});

describe('the guide pages', () => {
  beforeEach(() => { document.body.innerHTML = ''; });
  afterEach(() => { document.body.innerHTML = ''; });

  async function visit(path: string, setup?: (fakes: ReturnType<typeof fakeStores>) => void) {
    const fakes = fakeStores({ signedIn: true });
    setup?.(fakes);
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    await router.push(path);
    await router.isReady();
    mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
    await flushPromises();
    return { ...fakes, router };
  }

  it('a fresh hub opens the Setup guide by itself for its admin on the first page after signing in, once', async () => {
    const fakes = fakeStores({ signedIn: true });
    let kept: GuideProgress = {};
    fakes.api.guide.myGuide = fakeCaller<'myGuide'>(() => Promise.resolve(kept));
    fakes.api.guide.setMyGuide = fakeCaller<'setMyGuide'>((progress) => { kept = progress ?? {}; return Promise.resolve(kept); });
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    await router.push('/chat');
    await router.isReady();
    mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
    // the Setup guide's page loads on its own
    await vi.waitFor(() => { expect(router.currentRoute.value.name).toBe(ROUTES.setupGuide); });
    expect(kept.promptDismissedAt).toBeDefined();
    await router.push('/chat');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe(ROUTES.chat);
  });

  it('Guides lists the Setup guide with its progress and every tour', async () => {
    await visit('/guides');
    expect(document.querySelector('[data-testid="guides-setup-progress"]')?.textContent).toContain('0 of 9');
    expect(document.querySelectorAll('[data-testid="guides-tour"]')).toHaveLength(TOURS.length);
  });

  it('the Setup guide opens on the first step not done, and Next moves on', async () => {
    const { router } = await visit('/guides/setup');
    await flushPromises();
    expect(router.currentRoute.value.params['step']).toBe('welcome');
    expect(document.querySelector('[data-testid="guide-panel"]')?.getAttribute('data-step')).toBe('welcome');
    expect(document.querySelectorAll('[data-testid="guide-step"]')).toHaveLength(9);
    document.querySelector<HTMLElement>('[data-testid="guide-next"]')?.click();
    await flushPromises();
    expect(router.currentRoute.value.params['step']).toBe('systems');
  });

  it('the Search by meaning step offers only a provider’s model on a hub with no machine', async () => {
    await visit('/guides/setup/meaning', (fakes) => {
      fakes.api.guide.guideFacts = fakeCaller<'guideFacts'>(() => Promise.resolve(freshFacts({ meaning: { ready: false, building: false, options: 0, machine: false } })));
    });
    await vi.waitFor(() => { expect(document.querySelector('[data-testid="guide-meaning"]')?.getAttribute('data-ways')).toBe('provider'); });
    expect(document.querySelector('[data-testid="guide-meaning-local"]')).toBeNull();
    expect(document.querySelector('[data-testid="guide-meaning-provider"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="guide-panel"]')?.textContent).toContain('Ollama has nowhere to run');
  });

  it('the Search by meaning step offers both ways on a hub with a machine', async () => {
    await visit('/guides/setup/meaning');
    await vi.waitFor(() => { expect(document.querySelector('[data-testid="guide-meaning"]')?.getAttribute('data-ways')).toBe('both'); });
    expect(document.querySelector('[data-testid="guide-meaning-local"]')).not.toBeNull();
  });

  it('the Systems step puts fnloom’s own live once it connects, and leaves anyone else’s for review', async () => {
    const listing = (name: string, publisher: string): MarketplaceListingView => ({
      name: SystemName.parse(name), title: name, description: '', publisher, verifiedPublisher: true, reviewed: true, categories: [], downloads: 0, runsOn: 'anywhere', source: 'public',
      instances: 0, update: false, install: { type: 'package', version: '1.0.0', url: `https://fnloom.com/p/${name}.zip`, sha256: 'a'.repeat(64), size: 10, signature: 'sig' },
    });
    const installed = new Set<string>();
    const live = new Set<string>();
    const wentLive: string[] = [];
    await visit('/guides/setup/systems', (fakes) => {
      const market = fakes.api.marketplace;
      market.marketplaceSearch = fakeCaller<'marketplaceSearch'>(() => Promise.resolve({ listings: [listing('artifacts', 'fnloom'), listing('database', 'acme')], sources: [], problems: [] }));
      market.marketplaceReview = fakeCaller<'marketplaceReview'>((request) => Promise.resolve({
        source: request.source, name: SystemName.parse(request.name), instance: InstanceName.parse('main'), version: '1.0.0', sha256: 'b'.repeat(64), preview: { title: `Install ${request.name}`, parts: [], irreversible: false },
      }));
      market.marketplaceInstall = fakeCaller<'marketplaceInstall'>((request) => { installed.add(request.name); return Promise.resolve({ system: SystemName.parse(request.name), instance: InstanceName.parse('main'), version: '1.0.0' }); });
      market.systemReview = fakeCaller<'systemReview'>(({ system }) => Promise.resolve(review({ system, stage: live.has(system) ? 'live' : 'installed' })));
      market.goLive = fakeCaller<'goLive'>(({ system, hash }) => { wentLive.push(system); live.add(system); return Promise.resolve({ stage: 'live' as const, hash }); });
      fakes.api.guide.guideFacts = fakeCaller<'guideFacts'>(() => Promise.resolve(freshFacts({
        systems: { live: 4, installed: [...installed].map((name) => guideSystem(name, { stage: live.has(name) ? 'live' : 'installed' })), pairing: 0 },
      })));
    });
    await vi.waitFor(() => { expect(document.querySelectorAll('[data-testid="guide-system"]')).toHaveLength(2); });
    const press = async (id: string): Promise<void> => {
      await vi.waitFor(() => { expect(document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)?.disabled).toBe(false); });
      document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.click();
      await flushPromises();
    };
    // database isn't ticked to start in the step's picks here: tick it too
    const databaseTick = document.querySelector<HTMLInputElement>('[data-system="database"] [data-testid="guide-system-tick"]');
    if (databaseTick !== null && !databaseTick.checked) { databaseTick.click(); await flushPromises(); }
    await press('guide-systems-check');
    await press('guide-systems-install');
    const stage = (name: string): string | null | undefined => document.querySelector(`[data-testid="guide-system"][data-system="${name}"]`)?.getAttribute('data-stage');
    await vi.waitFor(() => { expect(stage('artifacts')).toBe('live'); });
    expect(wentLive).toEqual(['artifacts']);
    expect(stage('database')).toBe('review');
    expect(document.querySelector('[data-system="database"] [data-testid="guide-system-review-link"]')).not.toBeNull();
    expect(document.querySelector('[data-system="artifacts"] [data-testid="guide-system-review-link"]')).toBeNull();
    expect(document.querySelector('[data-testid="guide-systems-note"]')?.textContent).toContain('go live here');
  });

  it('a page’s ? starts its tour, and the card shows its first step', async () => {
    await visit('/admin/limits');
    document.querySelector<HTMLElement>('[data-testid="guide-help"]')?.click();
    await flushPromises();
    const card = document.querySelector('[data-testid="tour-card"]');
    expect(card?.getAttribute('data-tour')).toBe('budgets');
    expect(card?.textContent).toContain('Budgets');
  });
});
