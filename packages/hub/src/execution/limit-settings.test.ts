/** The admin's limit settings: no built-in ceilings, the defaults in force with their env vars, and the old built-ins migrated. */
import { describe, expect, it } from 'vitest';
import { ActorId, effectiveLimits, effectiveLimitText, LIMITS_DEFAULT, LIMITS_OLD_BUILT_IN, LIMITS_OPTION, LIMITS_VERSION, mintId, SUBAGENT_FN, subagentLimitsSentence } from '@fnloom/core';
import { testStore } from '../testing.ts';
import { instructionsFor, limitSettingsNow, readLimitSettings, setLimitSettings, useLimitEnv } from './limit-settings.ts';

const ADA = ActorId.parse(mintId('actor'));
const ENV = { turn: { time: 600_000, cost: 0.5 }, subagent: { time: 1_800_000, cost: 2 } };

describe('limit settings', () => {
  it('has no ceiling out of the box, and lists each default with the env var it comes from', async () => {
    useLimitEnv(ENV);
    const store = await testStore();
    const view = await readLimitSettings(store);
    expect(view.value).toEqual(LIMITS_DEFAULT);
    const { subagent, turn } = view.effective;
    for (const set of [subagent.ceilings, turn.ceilings]) {
      for (const limit of Object.values(set)) expect(limit).toEqual({ from: 'none' });
    }
    expect(subagent.defaults.time).toEqual({ value: 1_800_000, from: 'env', setting: 'FNLOOM_SUBAGENT_TIME' });
    expect(subagent.defaults.cost).toEqual({ value: 2, from: 'env', setting: 'FNLOOM_SUBAGENT_COST' });
    expect(subagent.defaults.steps).toEqual({ from: 'none' });
    expect(turn.defaults.time).toEqual({ value: 600_000, from: 'env', setting: 'FNLOOM_TURN_TIME' });
    expect(effectiveLimitText(subagent.defaults.time, 'ms')).toBe('30 min (default, FNLOOM_SUBAGENT_TIME)');
    expect(effectiveLimitText(subagent.ceilings.time, 'ms', true)).toBe('no ceiling');
  });

  it('follows the env vars: another FNLOOM_SUBAGENT_TIME is the default', async () => {
    useLimitEnv({ ...ENV, subagent: { time: 7_200_000, cost: 5 } });
    try {
      const view = await readLimitSettings(await testStore());
      expect(effectiveLimitText(view.effective.subagent.defaults.time, 'ms')).toBe('2 h (default, FNLOOM_SUBAGENT_TIME)');
      expect(effectiveLimitText(view.effective.subagent.defaults.cost, 'usd')).toBe('$5.00 (default, FNLOOM_SUBAGENT_COST)');
    } finally {
      useLimitEnv(ENV);
    }
  });

  it('holds an admin\'s ceiling (24 h) and default, and says so; the subagent tool states them', async () => {
    useLimitEnv(ENV);
    const store = await testStore();
    const view = await setLimitSettings(store, { turn: { ceilings: {} }, subagent: { defaults: { cost: 3 }, ceilings: { time: 24 * 3_600_000 } } }, ADA, 1);
    expect(view.value.version).toBe(LIMITS_VERSION);
    expect(effectiveLimitText(view.effective.subagent.ceilings.time, 'ms', true)).toBe('24 h (admin ceiling)');
    expect(effectiveLimitText(view.effective.subagent.ceilings.cost, 'usd', true)).toBe('no ceiling');
    expect(effectiveLimitText(view.effective.subagent.defaults.cost, 'usd')).toBe('$3.00 (set by an admin)');
    expect(effectiveLimitText(view.effective.subagent.defaults.time, 'ms')).toBe('30 min (default, FNLOOM_SUBAGENT_TIME)');
    // a value an admin saves equal to an old built-in stays (it is their choice now)
    await setLimitSettings(store, { turn: { ceilings: {} }, subagent: { defaults: {}, ceilings: { time: LIMITS_OLD_BUILT_IN.subagent.ceilings.time } } }, ADA, 2);
    expect((await readLimitSettings(store)).value.subagent.ceilings).toEqual({ time: LIMITS_OLD_BUILT_IN.subagent.ceilings.time });
    await readLimitSettings(store);
    const builtIn = subagentLimitsSentence(effectiveLimits(LIMITS_DEFAULT).subagent);
    expect(builtIn).toBe('By default it gets 30 min, $2.00 and no step limit (the hub\'s defaults). There is no ceiling: ask for what the job needs.');
    expect(instructionsFor(SUBAGENT_FN, `Limits: ${builtIn}`)).toBe('Limits: By default it gets 30 min, $2.00 and no step limit (the hub\'s defaults). An admin set these ceilings: 4 h; anything else has no ceiling.');
  });

  it('migrates settings an older hub stored: its built-in ceilings and defaults become none, an admin\'s own values stay', async () => {
    useLimitEnv(ENV);
    const store = await testStore();
    // an older hub stored its built-ins, with the subagent time ceiling changed by an admin to 8 h
    const old = { ...LIMITS_OLD_BUILT_IN, subagent: { ...LIMITS_OLD_BUILT_IN.subagent, ceilings: { ...LIMITS_OLD_BUILT_IN.subagent.ceilings, time: 8 * 3_600_000 } } };
    await store.table('hubOptions').put({ key: LIMITS_OPTION, value: old, setBy: ADA, updatedAt: 5 });
    const view = await readLimitSettings(store);
    expect(view.value).toEqual({ version: LIMITS_VERSION, turn: { ceilings: {} }, subagent: { defaults: {}, ceilings: { time: 8 * 3_600_000 } } });
    expect(view.effective.subagent.ceilings.cost).toEqual({ from: 'none' });
    expect(view.effective.subagent.defaults.time).toMatchObject({ from: 'env', setting: 'FNLOOM_SUBAGENT_TIME' });
    // rewritten once, keeping who set it
    const row = await store.table('hubOptions').get(LIMITS_OPTION);
    expect(row).toMatchObject({ value: view.value, setBy: ADA, updatedAt: 5 });
  });
});

describe('the limits in force now', () => {
  it('are the defaults with the env vars as the hub starts them, until settings are read', () => {
    useLimitEnv(ENV);
    expect(limitSettingsNow()).toEqual(effectiveLimits(LIMITS_DEFAULT, ENV));
    const other = { turn: { time: 60_000, cost: 0.1 }, subagent: { time: 120_000, cost: 0.2 } };
    useLimitEnv(other);
    expect(limitSettingsNow()).toEqual(effectiveLimits(LIMITS_DEFAULT, other));
    useLimitEnv(ENV);
  });
});
