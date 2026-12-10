import { effectiveLimits, LIMIT_INFO, LIMIT_KINDS, LIMITS_DEFAULT, LIMITS_VERSION, limitHit, SubagentChat, SubagentView, type LimitHit } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { bumpLabel, carryOnLabel, limitInput, limitPage, mayChangeLimit, moreOf, stoppedLine, withCeiling } from '../../logic/limits.ts';
import LimitCeilings from '../../../admin/components/LimitCeilings.vue';
import { STORES } from '../../../state/stores.ts';
import { fakeApi, fakeCaller, fakeStores } from '../../../test/fakes.ts';
import { run, summary } from '../../test/fakes.ts';
import BackgroundStrip from '../BackgroundStrip.vue';
import SessionList from '../SessionList.vue';
import TurnNotice from '../TurnNotice.vue';
import SubagentBar from './SubagentBar.vue';
import SubagentPanel from './SubagentPanel.vue';
import TurnLimitsChip from './TurnLimitsChip.vue';
import LimitDialog from './LimitDialog.vue';
import LimitNotice from './LimitNotice.vue';

afterEach(() => { document.body.innerHTML = ''; });

const STUBS = { global: { stubs: { RouterLink: { template: '<a class="router-link"><slot /></a>' } } } };
const TURN_TIME = limitHit('turn-time', 600_000, { where: { place: 'turn', turn: 'trn_a', session: 'ses_a' } });

describe('a limit that was hit', () => {
  it('names the limit and offers its actions, for every kind: one who may change it gets a way to, one who may not can ask', () => {
    for (const kind of LIMIT_KINDS) {
      const hit = limitHit(kind, 10, { where: { place: LIMIT_INFO[kind].place, system: 'fs' } });
      const mine = mount(LimitNotice, { props: { limit: hit, mayChange: true, admin: true }, ...STUBS });
      expect(mine.get('[data-testid=limit-stopped]').text(), kind).toContain(LIMIT_INFO[kind].label);
      const offered = ['limit-carry-on', 'limit-change', 'limit-page'].filter((id) => mine.find(`[data-testid=${id}]`).exists());
      expect(offered.length, `${kind} offers nothing to change it`).toBeGreaterThan(0);
      const theirs = mount(LimitNotice, { props: { limit: hit, mayChange: false }, ...STUBS });
      expect(theirs.find('[data-testid=limit-request]').exists(), kind).toBe(true);
      expect(theirs.find('[data-testid=limit-carry-on]').exists(), kind).toBe(false);
      expect(theirs.get('[data-testid=limit-who]').text(), kind).toMatch(/can change this limit/);
    }
  });

  it('says "Stopped: turn time (10 min)", carries on with ten more minutes in one click, and asks before changing it', async () => {
    const notice = mount(LimitNotice, { props: { limit: TURN_TIME, mayChange: true }, ...STUBS });
    expect(notice.get('[data-testid=limit-stopped]').text()).toBe('Stopped: turn time (10 min).');
    expect(notice.get('[data-testid=limit-carry-on]').text()).toBe('Continue with more time');
    await notice.get('[data-testid=limit-carry-on]').trigger('click');
    expect(notice.emitted('apply')).toEqual([[{ value: 1_200_000, for: 'once', carryOn: true }]]);
    expect(notice.get('[data-testid=limit-change]').text()).toBe('Change limit');
    const waited = mount(LimitNotice, { props: { limit: { ...TURN_TIME, waiting: true }, mayChange: true }, ...STUBS });
    expect(waited.get('[data-testid=limit-stopped]').text()).toBe('Stopped: turn time (10 min), while a call waited for approval.');
    // where its value came from, when the hub said: the env var's default, the chat's own
    const implicit = mount(LimitNotice, { props: { limit: { ...TURN_TIME, from: 'env' }, mayChange: true }, ...STUBS });
    expect(implicit.get('[data-testid=limit-stopped]').text()).toBe('Stopped: turn time (10 min; default, FNLOOM_TURN_TIME).');
    const own = mount(LimitNotice, { props: { limit: { ...TURN_TIME, from: 'chat' }, mayChange: true }, ...STUBS });
    expect(own.get('[data-testid=limit-stopped]').text()).toBe('Stopped: turn time (10 min; set for this chat).');
  });

  it('asks the admins once for a person who may not change it', async () => {
    const notice = mount(LimitNotice, { props: { limit: limitHit('budget', 5, { where: { place: 'admin-limits', budget: 'bgt_a' } }), mayChange: false }, ...STUBS });
    await notice.get('[data-testid=limit-request]').trigger('click');
    expect(notice.emitted('request')).toHaveLength(1);
    expect(notice.get('[data-testid=limit-request]').text()).toBe('Asked');
    expect(notice.get('[data-testid=limit-request]').attributes('disabled')).toBeDefined();
  });

  it('changes a limit in its own unit within the range, just this once or from now on, and offers to carry on', async () => {
    const dialog = mount(LimitDialog, { props: { open: true, limit: { ...TURN_TIME, max: 7_200_000, from: 'env' } }, attachTo: document.body });
    await nextTick();
    const body = document.body;
    expect(body.textContent).toContain('Now 10 min (default, FNLOOM_TURN_TIME); you can raise it up to 2 h (admin ceiling).');
    const input = body.querySelector<HTMLInputElement>('[data-testid=limit-value] input') ?? body.querySelector<HTMLInputElement>('input[type=number]');
    if (input === null) throw new Error('no input');
    expect(input.value).toBe('20');
    input.value = '45';
    input.dispatchEvent(new Event('input'));
    await nextTick();
    body.querySelectorAll<HTMLButtonElement>('[role=radio], button').forEach((button) => { if (button.textContent.trim() === 'From now on') button.click(); });
    await nextTick();
    expect(body.textContent).toContain('This chat keeps it for every message from now on.');
    body.querySelector<HTMLButtonElement>('[data-testid=limit-save-continue]')?.click();
    expect(dialog.emitted('apply')).toEqual([[{ value: 2_700_000, for: 'always', carryOn: true }]]);
    dialog.unmount();
  });

  it('says "no ceiling" and takes any value when no admin set one', async () => {
    const dialog = mount(LimitDialog, { props: { open: true, limit: { ...TURN_TIME, from: 'env' } }, attachTo: document.body });
    await nextTick();
    expect(document.body.textContent).toContain('Now 10 min (default, FNLOOM_TURN_TIME); no ceiling.');
    const input = document.body.querySelector<HTMLInputElement>('input[type=number]');
    if (input === null) throw new Error('no input');
    input.value = '600';
    input.dispatchEvent(new Event('input'));
    await nextTick();
    document.body.querySelector<HTMLButtonElement>('[data-testid=limit-save]')?.click();
    expect(dialog.emitted('apply')).toEqual([[{ value: 36_000_000, for: 'once', carryOn: false }]]);
    dialog.unmount();
  });

  it('refuses a value over the ceiling', async () => {
    const dialog = mount(LimitDialog, { props: { open: true, limit: { ...TURN_TIME, max: 1_800_000 } }, attachTo: document.body });
    await nextTick();
    const input = document.body.querySelector<HTMLInputElement>('input[type=number]');
    if (input === null) throw new Error('no input');
    input.value = '90';
    input.dispatchEvent(new Event('input'));
    await nextTick();
    expect(document.body.textContent).toContain('Give a number up to 30.');
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid=limit-save]')?.disabled).toBe(true);
    dialog.unmount();
  });

  it('shows on a stopped turn in place of the plain Continue, keeping Retry', async () => {
    const notice = mount(TurnNotice, { props: { reason: "I couldn't finish: The turn ran out of time (its limit is 10 min), and was stopped.", failures: 1, fatal: true, continuable: true, limit: TURN_TIME, mayChange: true }, ...STUBS });
    expect(notice.find('[data-testid=continue]').exists()).toBe(false);
    expect(notice.get('[data-testid=limit-carry-on]').text()).toBe('Continue with more time');
    expect(notice.find('[data-testid=retry]').exists()).toBe(true);
    await notice.get('[data-testid=limit-carry-on]').trigger('click');
    expect(notice.emitted('apply')).toHaveLength(1);
  });
});

describe('limit logic', () => {
  it('types time in minutes and spend in dollars, and gives "more" by the unit, never past the ceiling', () => {
    expect(limitInput('ms')).toMatchObject({ scale: 60_000, suffix: 'min' });
    expect(moreOf({ value: 600_000, unit: 'ms' })).toBe(1_200_000);
    expect(moreOf({ value: 3_600_000, unit: 'ms' })).toBe(7_200_000);
    expect(moreOf({ value: 3_600_000, unit: 'ms', max: 4_000_000 })).toBe(4_000_000);
    expect(moreOf({ value: 0.5, unit: 'usd' })).toBe(1.5);
    expect(moreOf({ value: 24, unit: 'steps' })).toBe(36);
    expect(bumpLabel('ms', 600_000)).toBe('+10 min');
    expect(bumpLabel('usd', 1)).toBe('+$1.00');
    expect(carryOnLabel('subagent-cost')).toBe('Continue with more to spend');
    expect(carryOnLabel('tool-failures')).toBe('Continue');
    expect(stoppedLine(limitHit('subagent-steps', 40))).toBe('Stopped: subagent steps (40 steps)');
  });

  it('holds a person to the admin\'s ceilings, not an admin, and links admins to where other limits are set', () => {
    // no ceiling out of the box: none, even when an older hub's hit carried one
    expect(withCeiling({ ...TURN_TIME, max: 7_200_000 }, effectiveLimits(LIMITS_DEFAULT), false).max).toBeUndefined();
    const set = effectiveLimits({ turn: { ceilings: { time: 86_400_000 } }, subagent: { defaults: {}, ceilings: { cost: 25 } } });
    expect(withCeiling(TURN_TIME, set, false).max).toBe(86_400_000);
    expect(withCeiling({ ...TURN_TIME, max: 5 }, set, true).max).toBeUndefined();
    expect(withCeiling(limitHit('subagent-cost', 2), set, false).max).toBe(25);
    expect(withCeiling(limitHit('subagent-time', 2), set, false).max).toBeUndefined();
    expect(mayChangeLimit({ changeBy: 'person' }, { admin: false, sends: true })).toBe(true);
    expect(mayChangeLimit({ changeBy: 'person' }, { admin: false, sends: false })).toBe(false);
    expect(mayChangeLimit({ changeBy: 'admin' }, { admin: false, sends: true })).toBe(false);
    expect(mayChangeLimit({ changeBy: 'admin' }, { admin: true, sends: false })).toBe(true);
    const bash: LimitHit = limitHit('bash-timeout', 120_000, { where: { place: 'system-config', system: 'fs', setting: 'FS_COMMAND_TIMEOUT' } });
    expect(limitPage(bash)).toMatchObject({ params: { name: 'fs', tab: 'config' } });
    expect(limitPage(TURN_TIME)).toBeUndefined();
  });
});

describe('a subagent on its card', () => {
  const VIEW = {
    call: 'run_call', agent: 'run_agent', session: 'ses_sub', title: 'Find the payment code', parent: 'ses_chat', level: 1, working: true, status: 'waiting',
    limits: { maxSpend: 2, timeout: 1_800_000, depth: 0 }, used: { steps: 11, calls: 14, cost: 0.42, time: 190_000 }, startedAt: 1_000, endsAt: 1_000 + 1_800_000, resumable: false,
  } as const;

  async function panel(view: object) {
    const api = fakeApi();
    api.limits.subagentView = fakeCaller<'subagentView'>(() => Promise.resolve(SubagentView.parse(view)));
    const fakes = fakeStores({ api, signedIn: true });
    const mounted = mount(SubagentPanel, {
      props: { run: run({ id: 'run_call', fn: 'hub/subagent', status: 'running' }), now: 1_000 + 190_000 },
      global: { provide: { [STORES]: fakes.stores }, stubs: { RouterLink: { props: ['to'], template: '<a class="router-link" :data-to="JSON.stringify(to)"><slot /></a>' } } },
    });
    for (let i = 0; i < 5; i += 1) await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { mounted, api };
  }

  it('shows its limits with where each comes from, and what it has used live, with quick raises and Open', async () => {
    const plain = await panel({ ...VIEW, limits: { ...VIEW.limits, from: { time: 'env', cost: 'env' } } });
    expect(plain.mounted.get('[data-testid=subagent-limits]').text()).toBe('up to 30 min (default, FNLOOM_SUBAGENT_TIME) · up to $2.00 (default, FNLOOM_SUBAGENT_COST) · no step limit');
    plain.mounted.unmount();
    const asked = await panel({ ...VIEW, limits: { maxSpend: 100, timeout: 36_000_000, maxSteps: 300, depth: 0, from: { time: 'asked', cost: 'ceiling', steps: 'raised' } } });
    expect(asked.mounted.get('[data-testid=subagent-limits]').text()).toBe('up to 10 h (asked for) · up to $100.00 (admin ceiling) · 300 steps (raised)');
    asked.mounted.unmount();
    const { mounted, api } = await panel(VIEW);
    expect(mounted.get('[data-testid=subagent-limits]').text()).toBe('up to 30 min · up to $2.00 · no step limit');
    expect(mounted.get('[data-testid=subagent-used]').text()).toBe('11 steps · 14 model calls · $0.42 · 3 min');
    expect(mounted.get('[data-testid=subagent-left]').text()).toContain('27 min left');
    expect(mounted.get('[data-testid=subagent-open]').attributes('data-to')).toContain('ses_sub');
    await mounted.get('[data-testid=subagent-more-time]').trigger('click');
    await mounted.get('[data-testid=subagent-more-money]').trigger('click');
    expect(api.limits.changeLimit.calls.map(([body]) => body)).toEqual([
      { kind: 'subagent-time', value: 2_400_000, for: 'once', run: 'run_call', carryOn: false },
      { kind: 'subagent-cost', value: 3, for: 'once', run: 'run_call', carryOn: false },
    ]);
    mounted.unmount();
  });

  it('says which limit stopped it and carries it on with more; one stopped otherwise gets Continue', async () => {
    const stoppedView = { ...VIEW, working: false, status: 'failed', endsAt: undefined, resumable: true, stopped: limitHit('subagent-time', 1_800_000, { where: { place: 'subagent', run: 'run_agent' } }) };
    const { mounted, api } = await panel(stoppedView);
    expect(mounted.get('[data-testid=limit-stopped]').text()).toBe('Stopped: subagent time (30 min).');
    await mounted.get('[data-testid=limit-carry-on]').trigger('click');
    expect(api.limits.changeLimit.calls.at(-1)?.[0]).toEqual({ kind: 'subagent-time', value: 3_600_000, for: 'once', run: 'run_call', carryOn: true });
    mounted.unmount();
    const cancelled = await panel({ ...VIEW, working: false, status: 'cancelled', endsAt: undefined, resumable: true, reason: 'It was stopped before it finished.' });
    expect(cancelled.mounted.get('[data-testid=subagent-reason]').text()).toBe('It was stopped before it finished.');
    await cancelled.mounted.get('[data-testid=subagent-continue]').trigger('click');
    expect(cancelled.api.limits.changeLimit.calls.at(-1)?.[0]).toMatchObject({ kind: 'subagent-time', value: 1_800_000, carryOn: true });
    cancelled.mounted.unmount();
  });
});

describe('a subagent opened as a chat', () => {
  async function stores(subs: object[]) {
    const api = fakeApi();
    api.limits.subagentChats = fakeCaller<'subagentChats'>(() => Promise.resolve(subs.map((sub) => SubagentChat.parse(sub))));
    return fakeStores({ api, signedIn: true });
  }

  it('lists a chat\'s subagents under it in the chat list, and opens one', async () => {
    const parent = summary({ id: 'ses_parent', title: 'Plan the fixes' });
    const other = summary({ id: 'ses_other', title: 'Something else' });
    const fakes = await stores([
      { session: 'ses_sub1', title: 'Read the approval code', parent: 'ses_parent', working: true, updatedAt: 2 },
      { session: 'ses_sub2', title: 'Check the bash parser', parent: 'ses_parent', working: false, updatedAt: 1 },
    ]);
    const list = mount(SessionList, {
      props: { items: [parent, other], current: 'ses_sub1', search: '', archived: false, loading: false, loaded: true, hasMore: false, loadingMore: false, creating: false, now: 0 },
      global: { provide: { [STORES]: fakes.stores }, stubs: { ListSearch: true, SessionRow: { props: ['session'], template: '<li class="session-row">{{ session.title }}</li>' } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    const rows = list.findAll('li').map((li) => li.text());
    expect(rows).toEqual(['Plan the fixes', 'Read the approval code', 'Check the bash parser', 'Something else']);
    const subs = list.findAll('[data-testid=subagent-chat-row] button');
    expect(subs[0]?.attributes('aria-current')).toBe('page');
    await subs[1]?.trigger('click');
    expect(list.emitted('open')).toEqual([['ses_sub2']]);
  });

  it('shows a breadcrumb back to the chat that started it, and Wrap up while it works', async () => {
    const fakes = await stores([]);
    const bar = mount(SubagentBar, {
      props: { call: 'run_call', parent: 'ses_parent', working: true, now: 0 },
      global: { provide: { [STORES]: fakes.stores }, stubs: { RouterLink: { props: ['to'], template: '<a :data-to="JSON.stringify(to)"><slot /></a>' } } },
    });
    expect(bar.get('[data-testid=subagent-back]').attributes('data-to')).toContain('ses_parent');
    expect(bar.get('[data-testid=subagent-back]').text()).toBe('The chat that started it');
    await bar.get('[data-testid=subagent-wrap-up]').trigger('click');
    expect(bar.emitted('wrapUp')).toHaveLength(1);
    await bar.setProps({ working: false });
    expect(bar.find('[data-testid=subagent-wrap-up]').exists()).toBe(false);
  });
});

describe('a chat\'s turn limits in the status bar', () => {
  const LIMITS = { cost: 0.5, time: 600_000 };

  it('turns to a warning at 80% of a running turn\'s time, with +10 min that the turn goes on with', async () => {
    const chip = mount(TurnLimitsChip, { props: { limits: LIMITS, agentSteps: 24, running: true, startedAt: 0, spent: 0.1, now: 300_000 } });
    expect(chip.get('[data-testid=turn-limits]').classes()).not.toContain('warn');
    expect(chip.get('[data-testid=turn-limits-open]').attributes('title')).toBe('Each turn here may take 10 min · $0.50 · 24 steps (the agent\'s own). Change it for this chat.');
    await chip.setProps({ now: 490_000 });
    expect(chip.get('[data-testid=turn-limits]').classes()).toContain('warn');
    expect(chip.get('[data-testid=turn-limits-open]').text()).toBe('8 of 10 min');
    await chip.get('[data-testid=turn-limits-bump]').trigger('click');
    expect(chip.emitted('raise')).toEqual([['turn-time', 1_200_000, 'once']]);
    // spend near its cap
    await chip.setProps({ now: 60_000, spent: 0.45 });
    expect(chip.get('[data-testid=turn-limits-open]').text()).toBe('$0.45 of $0.50');
    await chip.get('[data-testid=turn-limits-bump]').trigger('click');
    expect(chip.emitted('raise')?.at(-1)).toEqual(['turn-cost', 1.5, 'once']);
    // its steps near their limit
    await chip.setProps({ spent: 0, steps: 20 });
    expect(chip.get('[data-testid=turn-limits-open]').text()).toBe('20 of 24 steps');
    await chip.get('[data-testid=turn-limits-bump]').trigger('click');
    expect(chip.emitted('raise')?.at(-1)).toEqual(['turn-steps', 36, 'once']);
    // no warning when nothing runs
    await chip.setProps({ running: false });
    expect(chip.find('[data-testid=turn-limits-bump]').exists()).toBe(false);
  });

  it('says where each limit comes from, and "no ceiling" unless an admin set one', async () => {
    const chip = mount(TurnLimitsChip, { props: { limits: LIMITS, from: { time: 'env', cost: 'chat' }, running: false, now: 0 }, attachTo: document.body });
    expect(chip.get('[data-testid=turn-limits-open]').attributes('title')).toBe('Each turn here may take 10 min (default, FNLOOM_TURN_TIME) · $0.50 (set for this chat) · no step limit. Change it for this chat.');
    await chip.get('[data-testid=turn-limits-open]').trigger('click');
    await nextTick();
    expect(document.body.textContent).toContain('Now 10 min (default, FNLOOM_TURN_TIME); no ceiling');
    expect(document.body.textContent).toContain('Now $0.50 (set for this chat); no ceiling');
    chip.unmount();
    // in a subagent's chat the defaults are a subagent's
    const sub = mount(TurnLimitsChip, { props: { limits: LIMITS, from: { time: 'env', cost: 'asked' }, envOf: 'subagent', running: false, now: 0, ceilings: { time: 86_400_000 }, keepable: false }, attachTo: document.body });
    await sub.get('[data-testid=turn-limits-open]').trigger('click');
    await nextTick();
    expect(document.body.textContent).toContain('Now 10 min (default, FNLOOM_SUBAGENT_TIME); up to 24 h (admin ceiling)');
    sub.unmount();
  });

  it('sets this chat\'s limits from now on, held to the ceilings', async () => {
    const chip = mount(TurnLimitsChip, { props: { limits: LIMITS, agentSteps: 24, running: false, now: 0, ceilings: { time: 7_200_000, cost: 10, steps: 1_000 } }, attachTo: document.body });
    await chip.get('[data-testid=turn-limits-open]').trigger('click');
    await nextTick();
    const inputs = [...document.body.querySelectorAll<HTMLInputElement>('input[type=number]')];
    expect(inputs.map((input) => input.value)).toEqual(['10', '0.5', '24']);
    const [time, , steps] = inputs;
    if (time === undefined || steps === undefined) throw new Error('no inputs');
    time.value = '45';
    time.dispatchEvent(new Event('input'));
    steps.value = '200';
    steps.dispatchEvent(new Event('input'));
    await nextTick();
    document.body.querySelector<HTMLButtonElement>('[data-testid=turn-limits-save]')?.click();
    expect(chip.emitted('raise')).toEqual([['turn-time', 2_700_000, 'always'], ['turn-steps', 200, 'always']]);
    chip.unmount();
    // in a subagent's chat they are its own limits, changed for it alone
    const sub = mount(TurnLimitsChip, { props: { limits: LIMITS, running: false, now: 0, keepable: false }, attachTo: document.body });
    await sub.get('[data-testid=turn-limits-open]').trigger('click');
    await nextTick();
    expect(document.body.textContent).toContain('This subagent\'s limits');
    const minutes = document.body.querySelector<HTMLInputElement>('input[type=number]');
    if (minutes === null) throw new Error('no input');
    minutes.value = '20';
    minutes.dispatchEvent(new Event('input'));
    await nextTick();
    document.body.querySelector<HTMLButtonElement>('[data-testid=turn-limits-save]')?.click();
    expect(sub.emitted('raise')).toEqual([['turn-time', 1_200_000, 'once']]);
    sub.unmount();
  });
});

describe('the admin\'s ceilings', () => {
  it('reads the turn ceilings and subagent defaults and ceilings, and saves them', async () => {
    const fakes = fakeStores({ signedIn: true });
    const view = mount(LimitCeilings, { global: { provide: { [STORES]: fakes.stores } } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    const value = (id: string): HTMLInputElement => {
      const element = view.get(`[data-testid=${id}] input`).element;
      if (!(element instanceof HTMLInputElement)) throw new Error(`no input ${id}`);
      return element;
    };
    // nothing set: every field empty, each ceiling "none" and each default its env var's
    expect([value('ceiling-turn-time').value, value('ceiling-defaults-time').value, value('ceiling-ceilings-time').value]).toEqual(['', '', '']);
    expect(value('ceiling-ceilings-time').placeholder).toBe('none');
    expect(value('ceiling-defaults-time').placeholder).toBe('30 (FNLOOM_SUBAGENT_TIME)');
    expect(view.get('[data-testid=in-force-subagent-default-time]').text()).toBe('30 min (default, FNLOOM_SUBAGENT_TIME)');
    expect(view.get('[data-testid=in-force-subagent-default-cost]').text()).toBe('$2.00 (default, FNLOOM_SUBAGENT_COST)');
    expect(view.get('[data-testid=in-force-turn-default-time]').text()).toBe('10 min (default, FNLOOM_TURN_TIME)');
    expect(view.get('[data-testid=in-force-subagent-ceiling-time]').text()).toBe('none');
    expect(view.get('[data-testid=in-force-turn-ceiling-steps]').text()).toBe('none');
    // an admin sets a 24 h subagent ceiling and a $40 one
    await view.get('[data-testid=ceiling-ceilings-time] input').setValue('1440');
    await view.get('[data-testid=ceiling-ceilings-cost] input').setValue('40');
    await view.get('[data-testid=ceilings-save]').trigger('click');
    expect(fakes.api.limits.setLimitSettings.calls[0]?.[0]).toEqual({
      value: { version: LIMITS_VERSION, turn: { ceilings: {} }, subagent: { defaults: {}, ceilings: { time: 86_400_000, cost: 40 } } },
    });
    await nextTick();
    expect(view.get('[data-testid=in-force-subagent-ceiling-time]').text()).toBe('24 h (admin ceiling)');
  });
});

describe('a subagent\'s background pill', () => {
  it('opens its chat', async () => {
    const api = fakeApi();
    api.limits.subagentView = fakeCaller<'subagentView'>(() => Promise.resolve(SubagentView.parse({
      call: 'run_call', session: 'ses_sub', title: 'Find it', level: 1, working: true, status: 'waiting', limits: { maxSpend: 2, timeout: 60_000, depth: 0 },
      used: { steps: 1, calls: 1, cost: 0, time: 1 }, startedAt: 0, resumable: false,
    })));
    const fakes = fakeStores({ api, signedIn: true });
    const strip = mount(BackgroundStrip, {
      props: { runs: [run({ id: 'run_call', fn: 'hub/subagent', status: 'running', background: true }), run({ id: 'run_other', fn: 'fs/bash', status: 'running', background: true })], now: 0 },
      global: { provide: { [STORES]: fakes.stores }, stubs: { FnPill: true, RouterLink: { props: ['to'], template: '<a :data-to="JSON.stringify(to)"><slot /></a>' } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    const links = strip.findAll('[data-testid=subagent-open-link]');
    expect(links).toHaveLength(1);
    expect(links[0]?.attributes('data-to')).toContain('ses_sub');
  });
});
