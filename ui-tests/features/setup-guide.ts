/**
 * The Setup guide and the topic tours (`docs/plans/setup-guide.md`): on the mock, the guide opening by itself for the
 * admin of a brand-new hub (once), Guides in the person's menu at the foot of the sidebar (the drawer's on a phone),
 * the first-sign-in card on the chat's start page,
 * every step of the Setup guide (on the mock, the Systems step checks and installs the recommended systems and follows
 * them in: fnloom's own go live from the step, their config pages approved; the Search by meaning step offers both ways
 * on a hub with a machine and only a provider's embedding model on one without), Take me there and the chip back, the Guides page, a page's **?**, and every tour step by step, each step's
 * element found and ringed. In light and dark, on a desktop and a phone.
 */
import { GUIDE_STEPS } from '@fnloom/core';
import { check, count, feature, find, inEachScheme, isPhone, open, settle, tid, type FeatureContext } from '../kit.ts';

/** Set the mock hub up for the guide: a brand-new hub's facts or its own, with or without a machine, the picks taken away. */
async function mockGuide(ctx: FeatureContext, setting: { fresh?: boolean; machine?: boolean; reset?: boolean }): Promise<void> {
  const response = await fetch(ctx.url('/api/mock-guide'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(setting) });
  check(response.ok, `the mock hub refused ${JSON.stringify(setting)}: ${String(response.status)}`);
}

/** Open the person's menu at the foot of the sidebar (from the drawer on a phone). */
async function openUserMenu(ctx: FeatureContext): Promise<void> {
  const { page } = ctx;
  if (isPhone(ctx)) {
    await page.click(tid('open-nav'));
    await page.waitForSelector('[role="dialog"][aria-label="Navigation"] [data-testid="user-menu"]', { timeout: 10_000, visible: true });
    await settle(page, 400);
  }
  check(await count(page, 'nav-guides') === 0, 'Guides is no longer a sidebar entry');
  await page.click(isPhone(ctx) ? '[role="dialog"][aria-label="Navigation"] [data-testid="user-menu"]' : tid('user-menu'));
  await page.waitForSelector('[role="menuitem"][data-value="guides"]', { timeout: 10_000, visible: true });
  await settle(page, 300);
}

/** Wait for the tour card to show step `index` and to have finished looking for its element. */
async function tourStep(ctx: FeatureContext, tour: string, index: number): Promise<string> {
  await ctx.page.waitForFunction((id: string, at: number) => {
    const card = document.querySelector('[data-testid="tour-card"]');
    return card?.getAttribute('data-tour') === id && card.getAttribute('data-step') === String(at) && card.getAttribute('data-found') !== 'looking';
  }, { timeout: 15_000 }, tour, index);
  await settle(ctx.page, 300);
  return ctx.page.$eval(tid('tour-card'), (el) => el.getAttribute('data-found') ?? '');
}

export default feature({
  id: 'setup-guide', ref: 'plan 2026-12-08 setup guide', title: 'The Setup guide, Guides and the topic tours', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const me = await api.hub.call('me');
    const admin = me.role === 'admin';
    const kept = await api.hub.call('myGuide', {});
    try {
      await inEachScheme(ctx, async (shot, scheme) => {
        // a brand-new hub: the Setup guide opens by itself for its admin on the first page after signing in, once
        if (scheme === 'light' && ctx.mock && admin) {
          await api.hub.call('setMyGuide', {});
          await mockGuide(ctx, { fresh: true });
          try {
            await open(ctx, '/chat');
            await page.waitForFunction(() => location.pathname.startsWith('/guides/setup'), { timeout: 15_000 });
            await page.waitForSelector(tid('guide-panel'), { timeout: 15_000 });
            await settle(page, 500);
            await shot('auto-open');
            check((await api.hub.call('myGuide', {})).promptDismissedAt !== undefined, 'opening by itself counts as shown');
            await open(ctx, '/chat');
            await settle(page, 1_000);
            check(new URL(page.url()).pathname === '/chat', 'the Setup guide opens by itself only once');
          } finally {
            await mockGuide(ctx, { fresh: false });
          }
        }

        // Guides, in the person's menu at the foot of the sidebar
        if (scheme === 'light') {
          await open(ctx, '/chat');
          await openUserMenu(ctx);
          await shot('profile-menu');
          await page.click('[role="menuitem"][data-value="guides"]');
          await page.waitForFunction(() => location.pathname === '/guides', { timeout: 15_000 });
          await find(page, 'guides-tours');
        }

        // a person who never opened the guide: the first-sign-in card shows
        await api.hub.call('setMyGuide', {});
        if (scheme === 'light' && !isPhone(ctx)) {
          await open(ctx, '/chat');
          await find(page, 'guide-prompt');
          await shot('prompt');
          await page.click(tid('guide-prompt-start'));
          await page.waitForFunction(() => location.pathname.startsWith('/guides/setup/'), { timeout: 15_000 });
          await settle(page, 500);
          check((await api.hub.call('myGuide', {})).promptDismissedAt !== undefined, 'starting from the card puts it away');
        }

        // every step, in order, by its Next button (on the mock, the recommended systems not installed yet)
        if (ctx.mock) { await mockGuide(ctx, { reset: true, machine: true }); }
        await open(ctx, '/guides/setup/welcome', tid('guide-panel'));
        for (const [index, step] of GUIDE_STEPS.entries()) {
          await page.waitForSelector(`[data-testid="guide-panel"][data-step="${step}"]`, { timeout: 15_000 });
          await page.waitForSelector(tid('guide-state'), { timeout: 15_000 });
          await settle(page, 300);
          if (step === 'systems' && ctx.mock) {
            await find(page, 'guide-system');
            await page.evaluate(() => { document.querySelector('[data-testid="guide-systems"]')?.scrollIntoView({ block: 'start', behavior: 'instant' }); });
            await shot(`step-${String(index + 1)}-${step}`);
            if (await page.$eval(tid('guide-systems-check'), (el) => !(el instanceof HTMLButtonElement) || !el.disabled)) {
              await page.click(tid('guide-systems-check'));
              await page.waitForSelector('[data-testid="guide-system"][data-stage="checked"]', { timeout: 15_000 });
              await shot(`step-${String(index + 1)}-${step}-checked`);
              await page.click(tid('guide-systems-install'));
            }
            // fnloom's own go live from the step, no trip to their review pages; their config pages are ready
            await page.waitForSelector('[data-testid="guide-system"][data-system="artifacts"][data-stage="live"]', { timeout: 20_000 });
            await page.waitForSelector('[data-testid="guide-system"][data-system="database"][data-stage="live"]', { timeout: 20_000 });
            check(await count(page, 'guide-system-review-link') === 0, 'fnloom’s own systems don’t wait for review');
            const artifacts = await api.hub.call('systemReview', { system: 'artifacts' });
            check(artifacts.stage === 'live' && artifacts.clientApproved === true, 'artifacts is live with its client build approved');
            check((await page.$eval(tid('guide-systems-note'), (el) => el.textContent)).includes('go live here'), 'the step says fnloom’s own go live here');
            await settle(page, 300);
            await shot(`step-${String(index + 1)}-${step}-installed`);
          } else if (step === 'meaning' && ctx.mock && admin) {
            // a hub with a machine: both ways; one with none (a cloud hub used from phones): a provider's model only
            check(await page.$eval(tid('guide-meaning'), (el) => el.getAttribute('data-ways')) === 'both', 'a hub with a machine offers both ways');
            await shot(`step-${String(index + 1)}-${step}`);
            await mockGuide(ctx, { machine: false });
            try {
              await open(ctx, '/guides/setup/meaning', '[data-testid="guide-meaning"][data-ways="provider"]');
              check(await count(page, 'guide-meaning-local') === 0, 'no Ollama way on a hub with no machine');
              check((await page.$eval(tid('guide-panel'), (el) => el.textContent)).includes('Ollama has nowhere to run'), 'the step says why');
              await shot(`step-${String(index + 1)}-${step}-no-machine`);
            } finally {
              await mockGuide(ctx, { machine: true });
            }
            await open(ctx, '/guides/setup/meaning', '[data-testid="guide-meaning"][data-ways="both"]');
          } else {
            await shot(`step-${String(index + 1)}-${step}`);
          }
          if (index < GUIDE_STEPS.length - 1) {
            await page.click(tid('guide-next'));
          }
        }

        // Take me there, and the chip back
        await open(ctx, '/guides/setup/models', tid('guide-panel'));
        await page.click(tid('guide-there'));
        await page.waitForFunction(() => location.pathname.startsWith('/admin/models'), { timeout: 15_000 });
        await find(page, 'guide-return');
        await shot('take-me-there');
        await page.click(`${tid('guide-return')} a`);
        await page.waitForSelector('[data-testid="guide-panel"][data-step="models"]', { timeout: 15_000 });

        // Guides
        await open(ctx, '/guides', tid('guides-tours'));
        await shot('guides');

        // a page's ?
        if (admin) {
          await open(ctx, '/admin/limits', tid('guide-help'));
          await page.click(tid('guide-help'));
          check(await tourStep(ctx, 'budgets', 0) === 'yes', 'the Budgets page’s ? starts its tour on the Budgets tab');
          await shot('help-budgets');
          await page.click(tid('tour-end'));
        }

        // every tour, step by step (the tours this person sees are the ones Guides lists)
        await open(ctx, '/guides', tid('guides-tours'));
        const tours = await page.$$eval('[data-testid="guides-tour"]', (els) => els.map((el) => el.getAttribute('data-tour') ?? ''));
        check(tours.length >= (admin ? 9 : 4), `Guides lists ${String(tours.length)} tours`);
        for (const tour of tours) {
          await open(ctx, '/guides', tid('guides-tours'));
          await page.click(`[data-testid="guides-tour"][data-tour="${tour}"] [data-testid="guides-start-tour"]`);
          await find(page, 'tour-card');
          const steps = Number(await page.$eval(tid('tour-card'), (el) => el.getAttribute('data-steps')));
          for (let index = 0; index < steps; index++) {
            const found = await tourStep(ctx, tour, index);
            const expect = await page.$eval(tid('tour-card'), (el) => el.getAttribute('data-expect'));
            if (expect === 'yes') { check(found === 'yes', `${tour} step ${String(index + 1)}: its element isn't on the page`); }
            await shot(`tour-${tour}-${String(index + 1)}`);
            await page.click(tid('tour-next'));
          }
          await page.waitForFunction(() => document.querySelector('[data-testid="tour-card"]') === null, { timeout: 10_000 });
        }
      });
    } finally {
      await api.hub.call('setMyGuide', { ...kept, promptDismissedAt: kept.promptDismissedAt ?? Date.now() });
    }
  },
});
