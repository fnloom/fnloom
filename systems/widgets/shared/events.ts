/**
 * The events the widgets system tells the hub (`widgets/<name>`): a widget saved (new, or over the widget it changes),
 * and a widget whose bindings no longer fit its source (a column it draws or binds was renamed or removed). Each is seen
 * by whoever may see the widget (its sharing rule). Drawing a widget that works is the hub's run, not an event.
 */
import { event, g } from '@fnloom/sdk';

const FN = g.field(g.text(), { docs: 'The widget (a `widgets/widget` fn).' });
const SOURCE = g.field(g.text(), { docs: 'The fn it reads its table from (a saved query, a records query, …).' });

export const WidgetSaved = g.obj({
  fn: FN, source: SOURCE,
  title: g.field(g.text(), { docs: 'Its title.' }),
  version: g.field(g.num({ min: 1, whole: true }), { docs: 'Its version (1 when new).' }),
  created: g.field(g.bool(), { docs: 'True for a new widget, false for a new version of one.' }),
  by: g.field(g.text(), { docs: 'Who saved it (an actor id).' }),
});

export const WidgetBroken = g.obj({
  fn: FN, source: SOURCE,
  problems: g.field(g.list(g.text()), { docs: 'What no longer fits (at most 5, each cut to 200 characters): a column a visual binds that the source no longer gives, an arg bound to a missing column.' }),
  count: g.field(g.num({ min: 1, whole: true }), { docs: 'How many problems in all.' }),
});

/** The widgets system's events, by local name. */
export const widgetsEvents = {
  'widget.saved': event({
    group: 'widgets',
    description: 'A widget was saved: the person pressed Save under a proposal, as a new widget or over the one it changes.',
    title: 'Widget "{{title}}" saved ({{fn}}, version {{version}})',
    payload: WidgetSaved, subject: { kind: 'fn', field: 'fn' }, audience: { fn: 'fn' },
    search: { text: ['title'], embed: false },
    sample: { fn: 'widgets/open_tasks_by_stage', source: 'tasks/list_tasks', title: 'Open tasks by stage', version: 1, created: true, by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'widget.broken': event({
    group: 'widgets',
    description: 'A widget was drawn and some of its bindings no longer fit its source\'s columns (a column renamed or removed): those visuals are left out until it is changed. Fires once a day per widget and set of problems.',
    title: 'Widget {{fn}} no longer fits {{source}}',
    payload: WidgetBroken, subject: { kind: 'fn', field: 'fn' }, audience: { fn: 'fn' },
    sample: { fn: 'widgets/open_tasks_by_stage', source: 'tasks/list_tasks', problems: ['Bars: arg x binds column stage, which the result lacks.'], count: 1 },
    rate: { perMinute: 60 },
  }),
};
