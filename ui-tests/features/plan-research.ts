/**
 * A plan's research (`hub/ctx_plan_research`) against the mock hub: the plan with what a research found under it
 * (staged items of each class, with their sources), the Research form opened from the plan, the hub's own approval
 * card of a research waiting in a chat (what it reads with and where it stages, its fields to change before it
 * starts), and the plan agent's settings on its fn page (Admin › Fns › hub/plan_agent › Plan agent settings).
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'plan-research', ref: 'plan agent: research', title: 'A plan’s research: what it found, its form, its approval card and the agent’s settings', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const shot = (step: string): Promise<void> => ctx.shot(step);
    const noSideways = async (where: string): Promise<void> => {
      const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(!wide, `${where}: the page never scrolls sideways`);
    };
    const [listed] = (await api.hub.call('contextPlans', {})).items;
    check(listed !== undefined, 'the mock hub has a plan');
    const run = await api.hub.call('run', { run: listed.run });
    check(run.session !== undefined, 'the plan was made in a chat');

    // the plan, with what its research found under the outline
    await open(ctx, `/chat/${run.session ?? ''}`, tid('plan-card'));
    await page.click(tid('plan-card-open'));
    await find(page, 'plan-staged');
    check(await page.$$eval(tid('plan-staged-item'), (rows) => rows.length) === 4, 'every staged item waits under the plan');
    await page.$eval(tid('plan-staged'), (el) => { el.scrollIntoView({ block: 'start' }); });
    await noSideways('the plan with staged items');
    await settle(page);
    await shot('staged');

    // the Research form, from the plan's footer
    await page.click(tid('plan-research'));
    await find(page, 'plan-research-form');
    await page.click(`${tid('plan-research-systems')} [role="radio"]:nth-child(2)`);
    await find(page, 'plan-research-system-list');
    await page.click(tid('plan-research-system-fs'));
    await noSideways('the research form');
    await settle(page);
    await shot('form');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    // the research waiting for approval: the hub's own card, with its fields
    const chats = await api.hub.call('sessions', {});
    const research = chats.items.find((one) => one.title === 'Research the weekly report plan');
    check(research !== undefined, 'the mock hub has a research waiting for approval');
    await open(ctx, `/chat/${research.id}`, tid('plan-research-approval'));
    check((await page.$eval(tid('plan-research-approval'), (el) => el.textContent)).includes('Reads with'), 'the card says what it reads with');
    await noSideways('the research card');
    await settle(page);
    await shot('approval');
    // its fields, below what the hub says it would do
    await page.$eval(tid('plan-research-form'), (el) => { el.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await shot('approval-fields');

    // the plan agent's settings on its fn page
    await open(ctx, '/admin/systems/hub/fns/plan_agent?tab=plan-agent', tid('plan-agent-settings'));
    await find(page, 'plan-agent-save');
    await noSideways('the plan agent settings');
    await settle(page);
    await shot('settings');
  },
});
