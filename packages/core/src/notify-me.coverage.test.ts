/**
 * Messages sent from a notice and quiet hours: the label a chat shows for a button or a reply, the XML the model reads
 * (escaped), and quiet hours with equal ends, across midnight, and in a time zone the runtime doesn't know.
 */
import { describe, expect, it } from 'vitest';
import { inQuietHours, minuteOfDay, NOTIFIED_MESSAGE_NOTE, notifiedLabel, notifiedMessageXml } from './notify-me.ts';
import { NotificationId } from './primitives.ts';

const NOTICE = NotificationId.parse('ntf_1');

describe('a message sent from a notice', () => {
  it('is labelled by its button, or as a reply', () => {
    expect(notifiedLabel({ notification: NOTICE, title: 'Deploy', action: { id: 'approve', title: 'Approve' } })).toBe('via notification: Approve');
    expect(notifiedLabel({ notification: NOTICE, title: 'Deploy', reply: true })).toBe('via notification: reply');
  });

  it('reads to the model with its notice, button and reply, escaped', () => {
    expect(notifiedMessageXml({ notification: NOTICE, title: 'Deploy "prod" <now>', action: { id: 'approve', title: 'Yes & go' } }, 'ok <b>'))
      .toBe(`<via_notification notification="Deploy &quot;prod&quot; &lt;now&gt;" button="Yes &amp; go" action="approve" note="${NOTIFIED_MESSAGE_NOTE}">\nok &lt;b&gt;\n</via_notification>`);
    expect(notifiedMessageXml({ notification: NOTICE, title: 'Deploy', reply: true }, 'later')).toContain(' reply="true" ');
  });
});

describe('quiet hours', () => {
  const at = (hhmm: string): number => Date.parse(`2026-12-12T${hhmm}:00Z`);

  it('are none when their ends are equal, or when none are set', () => {
    expect(inQuietHours({ from: '22:00', to: '22:00' }, at('22:30'), 'UTC')).toBe(false);
    expect(inQuietHours(undefined, at('22:30'), 'UTC')).toBe(false);
  });

  it('run across midnight, and within one day', () => {
    const night = { from: '22:00', to: '07:00' };
    expect(inQuietHours(night, at('23:15'), 'UTC')).toBe(true);
    expect(inQuietHours(night, at('06:59'), 'UTC')).toBe(true);
    expect(inQuietHours(night, at('07:00'), 'UTC')).toBe(false);
    expect(inQuietHours({ from: '12:00', to: '13:00' }, at('12:30'), undefined)).toBe(true);
  });

  it('read the time in the person’s zone, or UTC for a zone the runtime doesn’t know', () => {
    expect(minuteOfDay(at('10:05'), 'Asia/Tokyo')).toBe(19 * 60 + 5);
    expect(minuteOfDay(at('10:05'), 'Not/AZone')).toBe(10 * 60 + 5);
  });
});
