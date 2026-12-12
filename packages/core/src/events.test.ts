import { describe, expect, it } from 'vitest';
import { checkGinValue } from './gin-a.ts';
import { harnessRegistry } from './gin-record.ts';
import {
  EventDecl, EventPattern, eventDeclProblems, eventLocalNameProblem, EventName, familyProblems, matchesEventPattern, recordEventName, renderEventTitle, stampAudience,
} from './events.ts';
import { NATIVE_EVENTS } from './events/native.ts';
import { Manifest } from './manifest.ts';
import { FN_LOCAL_NAME_PATTERN, fnOfModelNameByRule, modelFnName } from './model-names.ts';
import { QualifiedName, qualify } from './primitives.ts';

const r = harnessRegistry();
const payload = r.obj({ task: r.field(r.text(), { docs: 'The task.' }), name: r.text(), to: r.enum(['open', 'done']) }).toJSON();
const decl = (over: Partial<EventDecl> = {}): EventDecl => EventDecl.parse({
  name: 'task.state_changed', description: 'A task moved.', title: 'Task "{{name}}" is {{to}}', payload,
  audience: { record: { type: 'tasks/Task', field: 'task' } }, sample: { task: 'rec_1', name: 'Write', to: 'done' }, ...over,
});

describe('event declarations', () => {
  it('take a well-formed declaration', () => {
    expect(eventDeclProblems(decl())).toEqual([]);
  });

  it('refuse a payload that is not an object', () => {
    expect(eventDeclProblems(decl({ payload: r.text().toJSON() }))).toEqual([expect.stringContaining('must be an object type')]);
  });

  it('refuse a title, audience, subject, search or untrusted field the payload does not have', () => {
    const problems = eventDeclProblems(decl({
      title: 'Task {{nope}}', audience: { person: 'who' }, subject: { kind: 'run', field: 'run' }, untrusted: ['body'], search: { text: ['note'], embed: false },
    }));
    expect(problems).toHaveLength(5);
    expect(problems.join('\n')).toMatch(/title names nope/);
  });

  it('refuse a vault or secret field: events never carry secrets', () => {
    expect(eventDeclProblems(decl({ payload: r.obj({ task: r.text(), name: r.text(), to: r.text(), apiKey: r.text() }).toJSON() }))).toEqual([expect.stringContaining('apiKey would carry a secret')]);
    const vaulted = { name: 'obj', props: { task: { type: { name: 'text' } }, name: { type: { name: 'text' } }, to: { type: { name: 'text' } }, key: { type: { name: 'hub/VaultEntry' } } } };
    expect(eventDeclProblems(decl({ payload: vaulted }))).toEqual([expect.stringContaining('vault or secret type')]);
  });

  it('render titles over the payload, one level of dots, absent as nothing', () => {
    expect(renderEventTitle('{{name}} by {{who.name}}{{missing}}', { name: 'Write', who: { name: 'Ann' } })).toBe('Write by Ann');
    expect(renderEventTitle('{{tags}}', { tags: ['a', 'b'] })).toBe('a, b');
  });

  it('stamp audiences from the payload; a missing field leaves only admins', () => {
    expect(stampAudience([{ chat: 'chat' }, { people: 'with' }], { chat: 'ses_1', with: ['act_a', 'act_b'] })).toEqual([{ kind: 'chat', chat: 'ses_1' }, { kind: 'people', people: ['act_a', 'act_b'] }]);
    expect(stampAudience({ person: 'person' }, {})).toEqual([{ kind: 'admins' }]);
  });
});

describe('event names', () => {
  it('are lower snake case in dotted parts; capitals are the hub\'s record events', () => {
    expect(eventLocalNameProblem('task.state_changed')).toBeUndefined();
    expect(eventLocalNameProblem('rate_limited')).toBeUndefined();
    expect(eventLocalNameProblem('Task.created')).toMatch(/record events/);
    expect(eventLocalNameProblem('Task.created', { record: true })).toBeUndefined();
    expect(eventLocalNameProblem('task.__x')).toBeDefined();
    expect(EventName.safeParse('tasks/Task.updated').success).toBe(true);
    expect(EventName.safeParse('tasks/task.Done').success).toBe(false);
  });

  it('pass the fn local-name rule and read back from model names, declared and record events alike', () => {
    for (const name of ['tasks/task.state_changed', recordEventName('tasks/Task', 'created'), 'hub/run.settled', 'gmail/mail.received']) {
      const local = name.slice(name.indexOf('/') + 1);
      expect(FN_LOCAL_NAME_PATTERN.test(local), name).toBe(true);
      expect(fnOfModelNameByRule(modelFnName(QualifiedName.parse(name))), name).toBe(name);
    }
  });

  it('match patterns: one event, a family across systems, a system\'s every event', () => {
    expect(matchesEventPattern('tasks/task.done', 'tasks/task.done')).toBe(true);
    expect(matchesEventPattern('*/mail.received', 'gmail/mail.received', 'mail.received')).toBe(true);
    expect(matchesEventPattern('*/mail.received', 'outlook-mail/mail.received')).toBe(true);
    expect(matchesEventPattern('tasks/*', 'tasks/Task.created')).toBe(true);
    expect(matchesEventPattern('tasks/*', 'hub/run.settled')).toBe(false);
    expect(EventPattern.safeParse('*/*').success).toBe(false);
  });
});

describe('families', () => {
  it('need the identical payload type in every event of one family', () => {
    const one = decl({ name: 'mail.received', family: 'mail.received' });
    const same = { ...one };
    const other = { ...one, payload: r.obj({ task: r.text(), name: r.text(), to: r.text(), extra: r.text() }).toJSON() };
    expect(familyProblems([{ name: 'gmail/mail.received', decl: one }, { name: 'outlook-mail/mail.received', decl: same }])).toEqual([]);
    expect(familyProblems([{ name: 'gmail/mail.received', decl: one }, { name: 'x/mail.received', decl: other }])).toEqual([expect.stringContaining('x/mail.received has a different payload type')]);
  });
});

describe('the hub\'s own events', () => {
  it('declare every one well, with a sample that fits its payload', () => {
    expect(NATIVE_EVENTS.length).toBeGreaterThan(80);
    expect(new Set(NATIVE_EVENTS.map((event) => event.name)).size).toBe(NATIVE_EVENTS.length);
    for (const event of NATIVE_EVENTS) {
      expect(eventDeclProblems(event), event.name).toEqual([]);
      const checked = checkGinValue(r.parse(event.payload), event.sample, { unknownKeys: 'refuse', repair: false });
      expect(checked.ok, `${event.name}: ${checked.ok ? '' : checked.message}`).toBe(true);
    }
  });

  it('keep chatty ones off and outcomes on', () => {
    const on = (name: string): boolean => NATIVE_EVENTS.find((event) => event.name === name)?.default !== 'off';
    expect(on('run.started')).toBe(false);
    expect(on('run.settled')).toBe(true);
    expect(on('resource.changed')).toBe(false);
  });
});

describe('the manifest', () => {
  it('round-trips emits and listens', () => {
    const manifest = Manifest.parse({
      name: 'tasks', version: '1.0.0', description: 'Tasks.', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [],
      sectioners: [], actions: [], events: [], resources: false, config: { name: 'obj', props: {} }, requires: [],
      emits: [decl()], listens: ['hub/run.settled', '*/mail.received'],
    });
    expect(Manifest.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
    expect(manifest.emits?.[0]?.name).toBe('task.state_changed');
    expect(qualify('tasks', manifest.emits?.[0]?.name ?? '')).toBe('tasks/task.state_changed');
  });
});
