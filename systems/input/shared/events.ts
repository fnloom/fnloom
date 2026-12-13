/**
 * The events the input system tells the hub (`input/<name>`): a form shown to a person (a quick ask, a form written by
 * get_input, or a saved form run), and a form saved as a fn. The answers are the person's next message in the chat;
 * when they come is the hub's `hub/input.answered`, and what they say stays in the chat, so there is no answered event
 * here. Form titles are written by the agent that made the form, so they are fenced as untrusted.
 */
import { event, g } from '@fnloom/sdk';

export const FormShown = g.obj({
  form: g.field(g.optional(g.text()), { docs: 'The saved form (an `input/form` fn) it came from, when one.' }),
  title: g.field(g.text(), { docs: 'The form\'s title.' }),
  fields: g.field(g.num({ min: 0, whole: true }), { docs: 'How many fields it asks.' }),
  how: g.field(g.enum(['get_input', 'ask_text', 'ask_choice', 'ask_confirm', 'ask_number', 'ask_date', 'form']), { docs: 'get_input: written for the request; ask_*: a quick form; form: a saved form run.' }),
  chat: g.field(g.optional(g.text()), { docs: 'The chat it is shown in.' }),
  run: g.field(g.text(), { docs: 'The run that showed it.' }),
  person: g.field(g.text(), { docs: 'Who it asks (an actor id).' }),
});

export const FormSaved = g.obj({
  fn: g.field(g.text(), { docs: 'The saved form (an `input/form` fn).' }),
  title: g.field(g.text(), { docs: 'Its title.' }),
  fields: g.field(g.num({ min: 0, whole: true }), { docs: 'How many fields it asks.' }),
  how: g.field(g.enum(['save_form', 'get_input']), { docs: 'save_form: kept by the person; get_input: a new form kept as it was written.' }),
  by: g.field(g.text(), { docs: 'Whose it is (an actor id).' }),
});

/** The input system's events, by local name. */
export const inputEvents = {
  'form.shown': event({
    group: 'input',
    description: 'A form was shown to a person in a chat: a quick ask (ask_text, ask_choice, …), a form get_input wrote for the request, or a saved form run. Its answers come in the person\'s next message (hub/input.answered says when). Seen by the chat\'s people and the person asked.',
    title: 'Form "{{title}}" shown ({{fields}} fields)',
    payload: FormShown, subject: { kind: 'run', field: 'run' }, audience: [{ chat: 'chat' }, { person: 'person' }],
    untrusted: ['title'],
    sample: { form: 'input/project_details', title: 'Project details', fields: 4, how: 'form', chat: 'ses_1', run: 'run_1', person: 'act_1' },
    rate: { perMinute: 300 },
  }),
  'form.saved': event({
    group: 'input',
    description: 'A form was saved as an `input/form` fn: kept by the person from under a form (save_form), or a new form get_input wrote. Seen by whoever may see the fn.',
    title: 'Form "{{title}}" saved as {{fn}}',
    payload: FormSaved, subject: { kind: 'fn', field: 'fn' }, audience: { fn: 'fn' },
    untrusted: ['title'],
    search: { text: ['title'], embed: false },
    sample: { fn: 'input/project_details', title: 'Project details', fields: 4, how: 'save_form', by: 'act_1' },
    rate: { perMinute: 60 },
  }),
};
