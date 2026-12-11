import { UpdateSettings, type AvailableUpdate, type CheckReport } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { autoDecision, IDLE_GIVE_UP, inQuietHours, nextQuietStart, offsetIn, quietOffset, type AutoDecision, type AutoInput } from './auto.ts';

/** 2026-12-05 at a local time (UTC offset 0 in these tests). */
const at = (time: string): number => Date.parse(`2026-12-05T${time}:00Z`);

const FOUND: AvailableUpdate = {
  version: '1.1.0', versions: ['1.1.0'], steppingStones: [], rolling: true, rollingWhy: [], frontendRefresh: 'soft', destructive: [], actions: [],
  notes: [], warnings: [], extraCapabilities: [], customUpdater: false, foundAt: at('00:00'),
};
const REPORT: CheckReport = {
  format: 1, checker: '1.1.0', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], at: 'x', took: 1, verdict: 'pass', rolling: true, frontendRefresh: 'soft',
  estimate: { downloadBytes: 0, migrationSeconds: 0, downtimeSeconds: 0 }, items: [],
};

/** A decision that waits, matching `shape`, saying `text` in its why. */
function waits(decision: AutoDecision, shape: object, text: string): void {
  expect(decision).toMatchObject(shape);
  expect(decision.go ? '' : decision.why).toContain(text);
}

function input(change: Partial<AutoInput> = {}, settings: Partial<UpdateSettings> = {}): AutoInput {
  return {
    now: at('12:00'), offsetMinutes: 0, settings: UpdateSettings.parse({ autoInstall: true, ...settings }), found: FOUND, report: REPORT, blockingBefore: 0,
    idle: false, active: true, canInstall: true, rolling: false, ...change,
  };
}

describe('quiet hours', () => {
  it('reads a range, one that crosses midnight, and when the next one starts', () => {
    const quiet = { start: '02:00', end: '05:00' };
    expect(inQuietHours(at('03:00'), quiet, 0)).toBe(true);
    expect(inQuietHours(at('05:00'), quiet, 0)).toBe(false);
    expect(inQuietHours(at('23:30'), { start: '23:00', end: '05:00' }, 0)).toBe(true);
    expect(inQuietHours(at('01:00'), { start: '23:00', end: '05:00' }, 0)).toBe(true);
    expect(inQuietHours(at('12:00'), { start: '23:00', end: '05:00' }, 0)).toBe(false);
    expect(nextQuietStart(at('12:00'), quiet, 0)).toBe(Date.parse('2026-12-06T02:00:00Z'));
    expect(nextQuietStart(at('01:00'), quiet, 0)).toBe(at('02:00'));
    expect(nextQuietStart(at('03:00'), quiet, 0)).toBe(at('03:00'));
    // a local time zone (UTC-6): 02:00 there is 08:00 UTC
    expect(inQuietHours(at('08:30'), quiet, -360)).toBe(true);
  });

  it('reads them in their own zone, else the hub\'s, across a daylight saving change', () => {
    const quiet = { start: '02:00', end: '05:00' };
    // the hub's zone (New York, EST in December): 02:00 there is 07:00 UTC
    const ny = (now: string, settings: Partial<UpdateSettings> = {}) => {
      const { offsetMinutes: _fixed, ...rest } = input({ now: Date.parse(now), timeZone: 'America/New_York' }, settings);
      return autoDecision(rest);
    };
    expect(ny('2026-12-06T07:30:00Z', { quietHours: quiet }).go).toBe(true);
    expect(ny('2026-12-06T02:30:00Z', { quietHours: quiet })).toMatchObject({ go: false, at: Date.parse('2026-12-06T07:00:00Z') });
    // their own zone wins over the hub's: 02:00 in Tokyo is 17:00 UTC
    expect(ny('2026-12-06T17:30:00Z', { quietHours: { ...quiet, timeZone: 'Asia/Tokyo' } }).go).toBe(true);
    expect(ny('2026-12-06T07:30:00Z', { quietHours: { ...quiet, timeZone: 'Asia/Tokyo' } }).go).toBe(false);
    // New York springs forward on 8 March 2026: from noon on the 7th (EST), quiet hours at 03:00 start at 03:00 EDT,
    // 07:00 UTC, not 08:00 (the offset at noon)
    const late = { start: '03:00', end: '05:00' };
    expect(nextQuietStart(Date.parse('2026-03-07T17:00:00Z'), late, (moment) => quietOffset(moment, late, 'America/New_York'))).toBe(Date.parse('2026-03-08T07:00:00Z'));
    // and on the fall-back night (1 November 2026, 06:00 UTC), 03:00 EST is 08:00 UTC, not 07:00
    expect(nextQuietStart(Date.parse('2026-10-31T17:00:00Z'), late, (moment) => quietOffset(moment, late, 'America/New_York'))).toBe(Date.parse('2026-11-01T08:00:00Z'));
    expect(offsetIn(Date.parse('2026-07-01T00:00:00Z'), 'America/New_York')).toBe(-240);
    expect(offsetIn(0, 'Mars/Olympus')).toBeUndefined();
  });
});

describe('whether an automatic install starts now', () => {
  it('waits for a person for anything only a person can decide', () => {
    expect(autoDecision(input({}, { autoInstall: false }))).toMatchObject({ go: false, person: true });
    waits(autoDecision(input({ canInstall: false })), { go: false }, 'fnloom start');
    waits(autoDecision(input({ report: { ...REPORT, verdict: 'block', items: [{ id: 'b', level: 'block', area: 'systems', title: 'Shop is too old' }] } })), { go: false, person: true }, 'Shop is too old');
    expect(autoDecision(input({ report: { ...REPORT, verdict: 'warn', items: [{ id: 'w', level: 'warn', area: 'systems', title: 'Shop needs a look' }] } }))).toMatchObject({ go: false, person: true });
    expect(autoDecision(input({ blockingBefore: 1 }))).toMatchObject({ go: false, person: true });
    waits(autoDecision(input({ found: { ...FOUND, customUpdater: true } })), { go: false, person: true }, 'its own installer');
    // the organization backs its database up itself and an admin confirms a backup: the installer would ask, so it never starts alone
    waits(autoDecision(input({ backupNeedsPerson: true })), { go: false, person: true }, 'confirms a backup');
    waits(autoDecision(input({ found: { ...FOUND, extraCapabilities: ['db.write'] } })), { go: false, person: true }, 'db.write');
    waits(autoDecision(input({ found: { ...FOUND, destructive: [{ id: 'd', what: 'Old notes go.', backupRequired: true }] } })), { go: false, person: true }, 'Old notes go.');
    expect(autoDecision(input({ policy: { allows: { ok: false, why: 'pinned' }, window: { open: true }, blockOnWarn: false } }))).toMatchObject({ go: false, person: true, why: 'pinned' });
  });

  it('checks first, and installs data changes when the settings say so', () => {
    expect(autoDecision(input({ report: undefined }))).toMatchObject({ go: false, person: false });
    const destructive = { ...FOUND, destructive: [{ id: 'd', what: 'Old notes go.', backupRequired: true }] };
    expect(autoDecision(input({ found: destructive, now: at('03:00') }, { dataChanges: 'install' }))).toEqual({ go: true });
  });

  it('puts a short stop in the quiet hours, or at once when asked and nobody is active', () => {
    expect(autoDecision(input())).toMatchObject({ go: false, person: false, at: Date.parse('2026-12-06T02:00:00Z') });
    expect(autoDecision(input({ now: at('02:30') }))).toEqual({ go: true });
    expect(autoDecision(input({ active: true }, { when: 'asap' }))).toMatchObject({ go: false });
    expect(autoDecision(input({ active: false }, { when: 'asap' }))).toEqual({ go: true });
    // a required window reload also waits for the quiet hours
    expect(autoDecision(input({ rolling: true, idle: true, found: { ...FOUND, frontendRefresh: 'required' } }))).toMatchObject({ go: false });
  });

  it('installs one without a stop when idle, at once, or in the quiet hours, as chosen', () => {
    waits(autoDecision(input({ rolling: true })), { go: false }, 'nobody is using');
    expect(autoDecision(input({ rolling: true, idle: true }))).toEqual({ go: true });
    expect(autoDecision(input({ rolling: true }, { when: 'asap' }))).toEqual({ go: true });
    expect(autoDecision(input({ rolling: true, idle: true }, { when: 'quiet' }))).toMatchObject({ go: false });
    expect(autoDecision(input({ rolling: true, now: at('04:00') }, { when: 'quiet' }))).toEqual({ go: true });
    // waited three days for a quiet moment: the quiet hours will do
    const late = FOUND.foundAt + IDLE_GIVE_UP;
    expect(autoDecision(input({ rolling: true, now: late + 3 * 3_600_000 }))).toEqual({ go: true });
  });

  it("waits for the organization's maintenance window", () => {
    const policy = { allows: { ok: true as const }, window: { open: false, next: at('20:00'), why: 'Saturday nights' }, blockOnWarn: false };
    expect(autoDecision(input({ policy, now: at('03:00') }))).toEqual({ go: false, why: 'Saturday nights', person: false, at: at('20:00') });
    expect(autoDecision(input({ policy: { ...policy, window: { open: true } }, now: at('03:00') }))).toEqual({ go: true });
  });
});
