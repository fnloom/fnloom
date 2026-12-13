/**
 * The calendar kit's events on their own: every event a family of its own key with a sample that fits; what counts as
 * a change; a synced record read back as an event; and the emitter's folding, so a series is told once for its
 * occurrences, a first copy tells nothing, and the fn and the sync that sees its change share one dedupe key.
 */
import { describe, expect, it } from 'vitest';
import type { EmitOptions, EventEmits } from '@fnloom/sdk';
import { calendarEmitter, calendarEvents, changedFields, eventLikeOf, type CalendarEventRefs, type EventLike } from './events.ts';

/** The kit's events as one system's refs (`google-calendar/…`). */
const refs = Object.fromEntries(Object.entries(calendarEvents).map(([name, def]) => [name, { ref: 'event', name: `demo/${name}`, payload: def.payload, family: def.family }])) as unknown as CalendarEventRefs; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the refs a contract would make of the kit's events

/** A context that keeps what it is asked to emit. */
function emitter(): EventEmits & { readonly sent: Array<{ name: string; payload: unknown; options: EmitOptions | undefined }> } {
  const sent: Array<{ name: string; payload: unknown; options: EmitOptions | undefined }> = [];
  return {
    sent,
    emit: (event, payload, options) => { sent.push({ name: typeof event === 'string' ? event : event.name, payload, options }); return Promise.resolve({ stored: true }); },
    events: { on: () => true },
  };
}

const BASE: EventLike = { calendar: 'primary', title: 'Standup', start: '2026-12-14T09:00:00Z', end: '2026-12-14T09:15:00Z', allDay: false, attendees: [{ email: 'sam@example.com', response: 'accepted' }] };
const WHO = { person: 'act_1', account: 'ann@example.com' };

describe('the calendar kit\'s events', () => {
  it('are a family each, named by their key', () => {
    for (const [name, def] of Object.entries(calendarEvents)) { expect(def.family).toBe(name); }
    expect(calendarEvents['availability.asked'].default).toBe('off');
    expect(calendarEvents['event.created'].sensitivity).toBe('personal');
  });

  it('count a change of time, title, place or guests, not of an answer or the same instant in another zone', () => {
    expect(changedFields(BASE, { ...BASE, start: '2026-12-14T10:00:00+01:00' })).toEqual([]);
    expect(changedFields(BASE, { ...BASE, title: 'Daily', location: 'Room 4' })).toEqual(['title', 'location']);
    expect(changedFields(BASE, { ...BASE, attendees: [{ email: 'SAM@example.com', response: 'declined' }] })).toEqual([]);
    expect(changedFields(BASE, { ...BASE, attendees: [] })).toEqual(['attendees']);
  });

  it('read a synced record back as an event', () => {
    expect(eventLikeOf({ ...BASE, attendees: [{ email: 'sam@example.com', response: 'none' }], myResponse: 'none', reminders: [{ minutes: 5 }], conference: { link: 'https://meet.example.com/x' }, providerId: 'evt1' }))
      .toMatchObject({ title: 'Standup', myResponse: 'none', reminders: [{ minutes: 5 }], conference: { link: 'https://meet.example.com/x' } });
    expect(eventLikeOf({ title: 'no times' })).toBeUndefined();
  });

  it('tell a series once for its occurrences, nothing of a first copy, and give the fn and the sync one key', async () => {
    let now = Date.parse('2026-12-14T08:00:00Z');
    const told = calendarEmitter(refs, () => now);
    const ctx = emitter();
    const occurrence = (id: string, start: string) => ({ ...BASE, seriesId: 'ser1', start, end: start, providerId: id });
    for (const [id, start] of [['o1', '2026-12-14T09:00:00Z'], ['o2', '2026-12-15T09:00:00Z']] as const) {
      await told.synced(ctx, { kind: 'added', phase: 'delta', owner: 'act_1', account: 'ann@example.com', item: id, record: `rec_${id}`, after: occurrence(id, start) });
    }
    await told.synced(ctx, { kind: 'added', phase: 'full', owner: 'act_1', account: 'ann@example.com', item: 'o3', record: 'rec_o3', after: { ...BASE, title: 'Copied' } });
    expect(ctx.sent.map((one) => one.name)).toEqual(['demo/event.created']);
    expect(ctx.sent[0]?.options).toEqual({ dedupe: 'ann@example.com:ser1:created' });

    await told.changed(ctx, WHO, 'evt9', BASE, { ...BASE, title: 'Daily' }, 'hub');
    now += 5 * 60_000;
    await told.changed(ctx, WHO, 'evt9', BASE, { ...BASE, title: 'Daily' }, 'sync', 'rec_9');
    const keys = ctx.sent.filter((one) => one.name === 'demo/event.changed').map((one) => one.options?.dedupe);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });
});
