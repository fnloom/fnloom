import { describe, expect, it } from 'vitest';
import { commandTimeout, timeoutStop, TURN_MARGIN } from './commands.ts';

const LIMITS = { timeout: 120_000, maxTimeout: 600_000 };

describe('a command\'s timeout', () => {
  it('is what it asked for, else the default, held to the most a command may have, with a note when lowered', () => {
    expect(commandTimeout(undefined, LIMITS, 3_600_000)).toEqual({ timeout: 120_000, by: 'command', own: 120_000 });
    expect(commandTimeout(300_000, LIMITS, 3_600_000)).toEqual({ timeout: 300_000, by: 'command', own: 300_000 });
    const over = commandTimeout(1_800_000, LIMITS, 3_600_000);
    expect(over).toMatchObject({ timeout: 600_000, by: 'command', own: 600_000 });
    expect(over.note).toBe('The timeout you gave (30 min) is over the most a command may run here (10 min), so it got 10 min.');
  });

  it('is lowered to what its turn has left, so the command, not the turn, stops it and says why', () => {
    // the `sleep 25 && npm view …` case: the command would have had 10 minutes, the turn had 40 seconds left
    const plan = commandTimeout(600_000, LIMITS, 40_000);
    expect(plan).toMatchObject({ timeout: 40_000 - TURN_MARGIN, by: 'turn', own: 600_000 });
    expect(plan.note).toBe('Your turn had only 40 s left, so the command got 35 s instead of 10 min.');
    const stopped = timeoutStop(plan, LIMITS, { turn: 'trn_a', session: 'ses_a' });
    expect(stopped.message).toBe('The turn\'s time limit stopped the command after 35 s: that was all the time the turn had left (the command\'s own limit was 10 min). Answer with what you have; the person can continue the turn with more time.');
    // it carries the turn's time limit, so the chat offers Continue with more time
    expect(stopped.limit).toMatchObject({ kind: 'turn-time', fn: 'fs/bash', where: { place: 'turn', turn: 'trn_a', session: 'ses_a' } });
  });

  it('says when its own limit stopped it, how to give it more, and where the limit is set', () => {
    const own = timeoutStop(commandTimeout(undefined, LIMITS, 3_600_000), LIMITS);
    expect(own.message).toBe('The command\'s own time limit (2 min) stopped it before it finished. Run it again with a longer `timeout` (up to 10 min), or in smaller steps.');
    expect(own.limit).toMatchObject({ kind: 'bash-timeout', value: 120_000, max: 600_000, changeBy: 'admin', where: { place: 'system-config', system: 'fs', setting: 'FS_COMMAND_TIMEOUT' } });
    const most = timeoutStop(commandTimeout(600_000, LIMITS, 3_600_000), LIMITS);
    expect(most.message).toMatch(/That is the most a command may run here/);
    expect(most.limit?.where.setting).toBe('FS_COMMAND_TIMEOUT_MAX');
  });
});
