/**
 * Choosing where a source's files come from: Context › Sources › Add source › Folders on a machine opens its Instance
 * list by itself, one radio card per fs instance (its name on a line, where it runs and its roots below), the one chosen
 * marked; Done closes it, and Folders lists the instance's folders as checkbox cards, ticked as they are chosen. The
 * mock hub's fs kind has two instances (one not connected); a real hub's would need fs instances, so it is mock only.
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'source-instances', ref: 'n14 admin (instance picker as radio cards)', title: 'Choosing a source’s instance and folders', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    if (!ctx.mock) { return; }
    const { groups } = await api.hub.call('contextGroups', {});
    const group = groups.find((one) => one.level === 'manage');
    check(group !== undefined, 'the admin manages a group to add a source to');
    await open(ctx, `/context?group=${encodeURIComponent(group.id)}&tab=sources`, tid('sources-panel'));
    await page.click(tid('sources-add'));
    await find(page, 'source-kinds');
    await page.click('[data-kind="fs"]');
    await page.click(tid('source-next'));
    // nothing to type: the instances show at once, as radio cards
    await find(page, 'source-choice-list');
    await settle(page);
    const cards = await page.$$eval('[data-testid="source-where-instance"] [data-testid="source-choice"]', (all) => all.map((card) => {
      const name = card.querySelector('.name');
      return {
        name: name?.textContent ?? '', radio: card.querySelector('input')?.getAttribute('type') ?? '',
        // one line: under two font sizes tall
        oneLine: name !== null && name.getBoundingClientRect().height < parseFloat(getComputedStyle(name).fontSize) * 2,
      };
    }));
    check(cards.map((card) => card.name).join(',') === 'laptop,server', 'each instance is a card');
    check(cards.every((card) => card.radio === 'radio'), 'each card is a radio button');
    check(cards.every((card) => card.oneLine), 'each name stays on one line');
    await ctx.shot('instances');
    await page.click('[data-choice="laptop"] [data-testid="source-choice"]');
    await settle(page);
    check(await page.$eval('[data-choice="laptop"] input', (input) => input instanceof HTMLInputElement && input.checked), 'the chosen instance is marked');
    await ctx.shot('instance-chosen');
    await page.click(tid('source-choices-done'));
    await settle(page);
    await page.click(`${tid('source-where-folders')} ${tid('source-browse')}`);
    await find(page, 'source-choice-list');
    await settle(page);
    await page.click('[data-choice="projects"] [data-testid="source-choice"]');
    await settle(page);
    check(await page.$eval('[data-choice="projects"] input', (input) => input instanceof HTMLInputElement && input.type === 'checkbox' && input.checked), 'a folder ticks as a checkbox');
    await ctx.shot('folders');
  },
});
