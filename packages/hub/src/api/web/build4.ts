/**
 * Build 4's web slices: visibility (`accessSlice`), per-person connections (`connectionsSlice`) and pickers
 * (`pickerSlice`); and the calendar's other sources (`calendarSlice`), which ask read fns as the person.
 */
import { plugin } from '@ayepi/plugin';
import { PeopleRules } from '../../access/people.ts';
import { calendarSlice, pickerSlice } from '@fnloom/core';
import { tableServiceOf } from '../../tables/fns.ts';
import { calendarEntries, type CalendarDeps } from './calendar.ts';
import type { HubServices } from '../../boot/index.ts';
import type { FullHandlers } from './access.ts';
import { pick, type PickerDeps } from './pickers.ts';
import type { systemsPlugin } from './systems.ts';
import { accessPlugin, connectionsPlugin } from './visibility.ts';

/** The build 4 plugins. Require the systems plugin, which binds `hubAuth`. */
export function build4Plugins(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return [
    accessPlugin(hub, systems),
    connectionsPlugin(hub, systems),
    plugin({ name: 'web.picker', spec: pickerSlice, requires: [systems] })
      .handlers((): FullHandlers<typeof pickerSlice> => {
        const deps: PickerDeps = { access: hub.access, catalog: hub.catalog, fns: { search: (query, asker) => hub.fns.search.search(query, asker) }, store: hub.store, llm: hub.execution.llm, settings: hub.settings.queryEnv, people: new PeopleRules({ store: hub.store, capabilities: hub.capabilities }), data: hub.data };
        return { pick: ({ data, user }) => pick(deps, user.id, data) };
      }),
    plugin({ name: 'web.calendar', spec: calendarSlice, requires: [systems] })
      .handlers((): FullHandlers<typeof calendarSlice> => {
        const tables = tableServiceOf(hub);
        const deps: CalendarDeps = { catalog: hub.catalog, access: hub.access, read: (fn, args, user, signal) => tables.readAs({ fn, args }, user, signal) };
        return { calendarEntries: ({ data, user, signal }) => calendarEntries(deps, user, data, signal) };
      }),
  ] as const;
}
