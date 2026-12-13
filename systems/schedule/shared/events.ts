/**
 * The events the schedule system emits (`schedule/<name>`), declared in its contract's `events`. Schedules are fns,
 * not records, so their making, changing, pausing and removal are told here; each firing is told as it starts, waits,
 * settles or doesn't run (its `schedule/Firing` record events start off: these say it better). Every one is its
 * owner's (the schedule's person, plus admins).
 */
import { event, g } from '@fnloom/sdk';

const SCHEDULE = g.field(g.text(), { docs: 'The schedule fn\'s qualified name (schedule/<name>).' });
const OWNER = g.field(g.text(), { docs: 'The schedule\'s owner: the person it runs as (an actor id).' });
const TARGET = g.field(g.text(), { docs: 'The fn it runs.' });
const BY = g.field(g.text(), { docs: 'Who did it (an actor id; an agent fn when an agent did it for the person).' });
const FIRING = g.field(g.text(), { docs: 'The firing\'s id (`<schedule>@<planned instant>`).' });
const AT = g.field(g.timestamp(), { docs: 'When it was planned to run.' });
const ON_OWNER = { person: 'owner' } as const;
const ABOUT = { kind: 'fn', field: 'schedule' } as const;

/** How a firing that ran settled. */
const RAN = ['ran', 'failed', 'cancelled'] as const;
/** Why a firing never ran (or gave up): overlap, too late, refused, or waited for approval past its time. */
const NOT_RUN = ['skipped', 'missed', 'refused', 'expired'] as const;

/** Every event the schedule system emits, as its contract's `events`. */
export const scheduleEvents = {
  'schedule.created': event({
    group: 'schedules',
    description: 'A schedule was made (schedule/add): a fn of the person\'s will run by itself at the times it says. Not for a new version of one (schedule.changed).',
    title: 'Schedule {{schedule}} made: {{when}}, runs {{target}}',
    payload: g.obj({
      schedule: SCHEDULE, owner: OWNER, target: TARGET,
      when: g.field(g.text(), { docs: 'When it runs, in words ("Every Monday at 9:00 am").' }), zone: g.field(g.text(), { docs: 'Its time zone.' }),
      version: g.field(g.num({ min: 1, whole: true }), { docs: 'Its version.' }), by: BY,
    }),
    subject: ABOUT, audience: ON_OWNER, search: { text: ['when', 'target'], embed: false },
    sample: { schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', when: 'Every Monday at 9:00 am', zone: 'Europe/London', version: 1, by: 'act_1' },
  }),
  'schedule.changed': event({
    group: 'schedules',
    description: 'A schedule got a new version: its times, the fn it runs, its args, how its person is told, or whether its runs ask first (schedule/change, schedule/allow_runs). Pausing, resuming and skipping one run are their own events.',
    title: 'Schedule {{schedule}} changed: {{when}}',
    payload: g.obj({
      schedule: SCHEDULE, owner: OWNER, target: TARGET,
      when: g.field(g.text(), { docs: 'When it runs now, in words.' }), zone: g.field(g.text(), { docs: 'Its time zone.' }),
      version: g.field(g.num({ min: 1, whole: true }), { docs: 'Its new version.' }), by: BY,
    }),
    subject: ABOUT, audience: ON_OWNER, search: { text: ['when', 'target'], embed: false },
    sample: { schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', when: 'Every Monday and Thursday at 9:00 am', zone: 'Europe/London', version: 2, by: 'act_1' },
  }),
  'schedule.removed': event({
    group: 'schedules',
    description: 'A schedule was removed: it never runs again. Its past firings stay in its history.',
    title: 'Schedule {{schedule}} removed',
    payload: g.obj({ schedule: SCHEDULE, owner: OWNER, target: TARGET, by: BY }),
    subject: ABOUT, audience: ON_OWNER,
    sample: { schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', by: 'act_1' },
  }),
  'schedule.paused': event({
    group: 'schedules',
    description: 'A schedule was paused (by its person or an admin): it doesn\'t run until it is resumed, or until the day it was paused to.',
    title: 'Schedule {{schedule}} paused',
    payload: g.obj({ schedule: SCHEDULE, owner: OWNER, by: BY, until: g.field(g.optional(g.text()), { docs: 'The day it runs again by itself (YYYY-MM-DD in its zone), when given.' }) }),
    subject: ABOUT, audience: ON_OWNER,
    sample: { schedule: 'schedule/weekly_report', owner: 'act_1', by: 'act_1', until: '2027-01-04' },
  }),
  'schedule.resumed': event({
    group: 'schedules',
    description: 'A paused schedule was resumed by hand: it runs at its times again. Not told for a pause that ran out on its day.',
    title: 'Schedule {{schedule}} resumed',
    payload: g.obj({ schedule: SCHEDULE, owner: OWNER, by: BY }),
    subject: ABOUT, audience: ON_OWNER,
    sample: { schedule: 'schedule/weekly_report', owner: 'act_1', by: 'act_1' },
  }),
  'schedule.skipped_next': event({
    group: 'schedules',
    description: 'One coming run of a schedule (a day, or a day and time) was skipped by hand (schedule/skip); the others stay.',
    title: 'Schedule {{schedule}} skips {{day}}',
    payload: g.obj({
      schedule: SCHEDULE, owner: OWNER, by: BY,
      day: g.field(g.text(), { docs: 'The day skipped (YYYY-MM-DD in its zone).' }), time: g.field(g.optional(g.text()), { docs: 'The time skipped (HH:MM), or absent for every run that day.' }),
    }),
    subject: ABOUT, audience: ON_OWNER,
    sample: { schedule: 'schedule/weekly_report', owner: 'act_1', by: 'act_1', day: '2026-12-28', time: '09:00' },
  }),
  'firing.started': event({
    group: 'schedules',
    description: 'A schedule\'s run started: at its time (or late, catching up after the hub was down), or run now by hand.',
    title: '{{schedule}} started',
    payload: g.obj({
      firing: FIRING, schedule: SCHEDULE, owner: OWNER, target: TARGET, at: AT,
      late: g.field(g.num({ min: 0 }), { docs: 'How late it started, in ms (0 for one run by hand).' }),
      manual: g.field(g.bool(), { docs: 'Run now by hand, not at its time.' }),
      run: g.field(g.text(), { docs: 'Its run.' }),
    }),
    subject: ABOUT, audience: ON_OWNER,
    sample: { firing: 'schedule/weekly_report@1797670800000', schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', at: new Date('2026-12-14T09:00:00Z'), late: 1200, manual: false, run: 'run_1' },
  }),
  'firing.waiting': event({
    group: 'schedules',
    description: 'A schedule\'s run waits for its person to approve what it does: it waits until its next run is due, then gives up (firing.not_run, expired).',
    title: '{{schedule}} waits for approval',
    payload: g.obj({ firing: FIRING, schedule: SCHEDULE, owner: OWNER, target: TARGET, at: AT, run: g.field(g.text(), { docs: 'Its run.' }), until: g.field(g.optional(g.timestamp()), { docs: 'When it gives up waiting.' }) }),
    subject: ABOUT, audience: ON_OWNER,
    sample: { firing: 'schedule/weekly_report@1797670800000', schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', at: new Date('2026-12-14T09:00:00Z'), run: 'run_1', until: new Date('2026-12-21T09:00:00Z') },
  }),
  'firing.finished': event({
    group: 'schedules',
    description: 'A schedule\'s run settled: it ran, failed or was cancelled, with the one line its person is (or would be) told. For one that never ran, see firing.not_run.',
    title: '{{schedule}} {{status}}: {{summary}}',
    payload: g.obj({
      firing: FIRING, schedule: SCHEDULE, owner: OWNER, target: TARGET, at: AT,
      status: g.field(g.enum([...RAN]), { docs: 'How it settled.' }),
      run: g.field(g.optional(g.text()), { docs: 'Its run.' }), manual: g.field(g.bool(), { docs: 'Run now by hand.' }),
      summary: g.field(g.optional(g.text({ maxLength: 160 })), { docs: 'The one-line summary: its result, or why it failed.' }),
      cost: g.field(g.optional(g.num({ min: 0 })), { docs: 'What it cost, in USD, when known.' }),
    }),
    subject: ABOUT, audience: ON_OWNER, untrusted: ['summary'], search: { text: ['summary'], embed: false },
    sample: { firing: 'schedule/weekly_report@1797670800000', schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', at: new Date('2026-12-14T09:00:00Z'), status: 'ran', run: 'run_1', manual: false, summary: 'Sent the weekly report to 4 people.' },
  }),
  'firing.not_run': event({
    group: 'schedules',
    description: 'A schedule\'s run due at a time didn\'t happen: skipped (the one before was still going), missed (it couldn\'t start in time: the hub was down past the grace), refused (a limit, or the hub said no) or expired (it waited for approval past its time). Missed runs found together are told one by one.',
    title: '{{schedule}} didn\'t run ({{status}}): {{why}}',
    payload: g.obj({
      firing: FIRING, schedule: SCHEDULE, owner: OWNER, target: TARGET, at: AT,
      status: g.field(g.enum([...NOT_RUN]), { docs: 'Why it didn\'t run, in one word.' }),
      why: g.field(g.text(), { docs: 'Why, in words.' }),
    }),
    subject: ABOUT, audience: ON_OWNER, search: { text: ['why'], embed: false },
    sample: { firing: 'schedule/weekly_report@1797670800000', schedule: 'schedule/weekly_report', owner: 'act_1', target: 'reports/weekly', at: new Date('2026-12-14T09:00:00Z'), status: 'missed', why: 'It couldn\'t start in time.' },
  }),
  'limit.reached': event({
    group: 'schedules',
    description: 'A person\'s schedules hit a limit the admin set, so a run was refused: too many schedules (the newest don\'t run), or too many runs in a day. Told once per person, limit and day.',
    title: 'Schedules of {{owner}} reached a limit: {{limit}} ({{value}})',
    payload: g.obj({
      owner: OWNER, limit: g.field(g.enum(['schedules', 'runs-per-day']), { docs: 'Which limit (the schedule config\'s perPerson or firingsPerDay).' }),
      value: g.field(g.num({ min: 0, whole: true }), { docs: 'The limit\'s value.' }), schedule: SCHEDULE,
    }),
    subject: { kind: 'person', field: 'owner' }, audience: [ON_OWNER, 'admins'],
    sample: { owner: 'act_1', limit: 'runs-per-day', value: 200, schedule: 'schedule/every_15_minutes' },
  }),
  'reminder.sent': event({
    group: 'schedules',
    description: 'A reminder (schedule/remind, usually run by a schedule) was sent to its person.',
    title: 'Reminder: {{text}}',
    payload: g.obj({
      person: g.field(g.text(), { docs: 'Who was reminded (an actor id).' }), text: g.field(g.text({ maxLength: 500 }), { docs: 'The reminder\'s words, up to 500 characters.' }),
      at: g.field(g.timestamp(), { docs: 'When it was sent.' }), schedule: g.field(g.optional(g.text()), { docs: 'The schedule that ran it, when one did.' }),
    }),
    subject: { kind: 'person', field: 'person' }, audience: { person: 'person' }, search: { text: ['text'], embed: false },
    sample: { person: 'act_1', text: 'Take the bins out.', at: new Date('2026-12-14T19:00:00Z'), schedule: 'schedule/bins' },
  }),
};
