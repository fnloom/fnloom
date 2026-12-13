/**
 * The events the code system tells the hub (`code/<name>`): a code fn saved (written by make_code, or a program saved
 * with save_code), a code fn's run stopped by a limit or failing inside its program, and make_code giving up. A run that
 * works is the hub's `hub/run.settled`. Each is seen by whoever may see the code fn (its sharing rule); a failed
 * authoring, by whoever sees its run.
 */
import { event, g } from '@fnloom/sdk';

const FN = g.field(g.text(), { docs: 'The code fn (`code/<name>`).' });

export const ProgramSaved = g.obj({
  fn: FN,
  version: g.field(g.num({ min: 1, whole: true }), { docs: 'Its version (1 when new).' }),
  how: g.field(g.enum(['make_code', 'save_code']), { docs: 'make_code: written from words by the authoring agent; save_code: a program saved as given.' }),
  request: g.field(g.optional(g.text()), { docs: 'What it was asked to do, cut to 300 characters (make_code).' }),
  by: g.field(g.text(), { docs: 'Who asked (an actor id).' }),
});

export const ProgramFailed = g.obj({
  fn: FN,
  run: g.field(g.text(), { docs: 'The run that failed.' }),
  kind: g.field(g.enum(['limit', 'failed', 'call_failed']), { docs: 'limit: a limit stopped it (time, steps, calls, size); failed: the program threw; call_failed: a fn it calls failed.' }),
  message: g.field(g.text(), { docs: 'What went wrong, cut to 500 characters.' }),
});

export const AuthoringFailed = g.obj({
  run: g.field(g.text(), { docs: 'The make_code run.' }),
  request: g.field(g.text(), { docs: 'What it was asked to write, cut to 300 characters.' }),
  why: g.field(g.text(), { docs: 'Why it gave up, with its last problems, cut to 500 characters.' }),
});

/** The code system's events, by local name. */
export const codeEvents = {
  'program.saved': event({
    group: 'code',
    description: 'A code fn was saved: new, or a new version of one (make_code wrote it from words, or save_code kept a program). Seen by whoever may see the fn.',
    title: 'Code fn {{fn}} saved (version {{version}})',
    payload: ProgramSaved, subject: { kind: 'fn', field: 'fn' }, audience: { fn: 'fn' },
    untrusted: ['request'],
    search: { text: ['request'], embed: false },
    sample: { fn: 'code/split_bill', version: 1, how: 'make_code', request: 'Split a bill between people, with a tip.', by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'program.failed': event({
    group: 'code',
    description: 'A code fn\'s run failed inside its program: a limit stopped it (time, steps, calls or size), the program threw, or a fn it calls failed. The run\'s settling (hub/run.settled) says the rest. Not for wrong args (refused before it runs).',
    title: '{{fn}} failed ({{kind}}): {{message}}',
    payload: ProgramFailed, subject: { kind: 'fn', field: 'fn' }, audience: [{ fn: 'fn' }, { run: 'run' }],
    sample: { fn: 'code/split_bill', run: 'run_1', kind: 'limit', message: 'It ran past its 5000 ms.' },
    rate: { perMinute: 300 },
  }),
  'authoring.failed': event({
    group: 'code',
    description: 'make_code gave up without writing a code fn: the program it wrote kept failing its checks or tests.',
    title: 'No code fn written: {{why}}',
    payload: AuthoringFailed, subject: { kind: 'run', field: 'run' }, audience: { run: 'run' },
    untrusted: ['request'],
    sample: { run: 'run_1', request: 'Work out compound interest by month.', why: 'Its tests kept failing: month 12 gave 1127.0, expected 1126.83.' },
    rate: { perMinute: 60 },
  }),
};
