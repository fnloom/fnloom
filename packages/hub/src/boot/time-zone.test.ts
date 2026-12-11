/** The hub's default time zone: the admin's setting wins over FNLOOM_TIME_ZONE, which wins over the machine's. */
import { afterEach, describe, expect, it } from 'vitest';
import { ActorId } from '@fnloom/core';
import { testStore } from '../testing.ts';
import { defaultPlace, placeOf, setHubPlace, timeInfo } from '../execution/time.ts';
import { applyHubTimeZone, hubZoneOf, setHubTimeZone } from './time-zone.ts';

const ADMIN = ActorId.parse('act_admin');
const NOW = Date.parse('2026-03-08T12:00:00Z');

describe('the hub time zone', () => {
  afterEach(() => { setHubPlace({ timeZone: 'UTC' }); });

  it('takes the setting, else the env, else the machine (an unknown zone is skipped)', () => {
    expect(hubZoneOf('Europe/Berlin', 'America/Chicago', 'UTC')).toEqual({ timeZone: 'Europe/Berlin', source: 'setting', env: 'America/Chicago', machine: 'UTC' });
    expect(hubZoneOf(undefined, 'America/Chicago', 'UTC')).toMatchObject({ timeZone: 'America/Chicago', source: 'env' });
    expect(hubZoneOf('Nowhere/Land', '', 'Asia/Tokyo')).toEqual({ timeZone: 'Asia/Tokyo', source: 'machine', machine: 'Asia/Tokyo' });
    expect(hubZoneOf(undefined, 'Bad/Zone', 'Bad/Machine')).toMatchObject({ timeZone: 'UTC', source: 'machine' });
  });

  it('applies a stored zone at once, over the env, and clearing it goes back to the env', async () => {
    const store = await testStore();
    expect((await applyHubTimeZone(store, 'America/Chicago')).timeZone).toBe('America/Chicago');
    expect(defaultPlace().timeZone).toBe('America/Chicago');
    const set = await setHubTimeZone(store, 'America/Chicago', 'America/New_York', ADMIN, NOW);
    expect(set).toMatchObject({ timeZone: 'America/New_York', source: 'setting', env: 'America/Chicago' });
    // a person the hub has no zone for, on the day New York springs forward, is in the hub's zone
    const place = placeOf({});
    expect(place.timeZone).toBe('America/New_York');
    expect(timeInfo(NOW, place.timeZone).local).toBe('2026-03-08T08:00:00-04:00');
    // a new start reads it back
    setHubPlace({ timeZone: 'UTC' });
    expect((await applyHubTimeZone(store, 'America/Chicago')).source).toBe('setting');
    expect(defaultPlace().timeZone).toBe('America/New_York');
    expect(await setHubTimeZone(store, 'America/Chicago', null, ADMIN, NOW)).toMatchObject({ timeZone: 'America/Chicago', source: 'env' });
    expect(defaultPlace().timeZone).toBe('America/Chicago');
  });

  it('refuses a zone it doesn\'t know', async () => {
    const store = await testStore();
    await expect(setHubTimeZone(store, '', 'Mars/Olympus', ADMIN, NOW)).rejects.toMatchObject({ status: 400 });
    expect(await store.table('hubOptions').get('hub.timeZone')).toBeUndefined();
  });
});
