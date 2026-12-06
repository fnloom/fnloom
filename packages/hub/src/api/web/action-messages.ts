/**
 * Action messages over the web (admins; `execution/action-messages.ts`): the switches, and one system instance's
 * outside actions (an MCP server's tools) with their templates, which an admin edits, resets to what the model wrote,
 * or has the model write again. An edit with a template that fails its check saves nothing and says why.
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { actionMessagesSlice, type ActionTemplatesView, type FnRecord, type QualifiedName } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { isOutsideAction } from '../../execution/action-messages.ts';
import { allRows } from '../../store/rows.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The action messages plugin. Requires the systems plugin, which binds `adminOnly`. */
export function actionMessagesPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const actions = () => hub.execution.actionMessages;
  /** An outside action's fn, or 404. */
  const outside = async (name: QualifiedName): Promise<FnRecord> => {
    const record = await hub.catalog.fn(name);
    const kind = record === undefined || record.decl.kind === 'native' ? undefined : await hub.catalog.kind(record.decl.kind);
    if (record === undefined || !isOutsideAction(record, kind)) throw reject(404, 'NOT_AN_ACTION', `${name} is not an outside action whose words a model writes.`);
    return record;
  };
  return plugin({ name: 'web.actionMessages', spec: actionMessagesSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof actionMessagesSlice> => ({
      actionMessages: () => actions().settings(),
      setActionMessages: ({ data, user }) => actions().setSettings(data.value, user.id),
      actionTemplates: async ({ data }) => {
        const fns = await allRows(hub.store.table('fns'), { where: { system: data.system } });
        const kinds = new Map<string, boolean>();
        const views: ActionTemplatesView[] = [];
        for (const record of fns.sort((a, b) => a.name.localeCompare(b.name))) {
          if (data.instance !== undefined && (record.decl.routing?.to !== 'instance' || record.decl.routing.instance !== data.instance)) continue;
          if (record.decl.kind === 'native' || record.decl.status !== undefined) continue;
          let marked = kinds.get(record.decl.kind);
          if (marked === undefined) {
            marked = (await hub.catalog.kind(record.decl.kind))?.decl.outside === true;
            kinds.set(record.decl.kind, marked);
          }
          if (marked) views.push(await actions().view(record));
        }
        return views;
      },
      editActionTemplates: async ({ data, user }) => {
        const record = await outside(data.fn);
        const edit = await actions().edit(record, data.templates, user.id);
        return { view: await actions().view(record), problems: edit.problems };
      },
      resetActionTemplates: async ({ data }) => {
        const record = await outside(data.fn);
        await actions().reset(record);
        return actions().view(record);
      },
      rewriteActionTemplates: async ({ data, user }) => {
        const record = await outside(data.fn);
        const written = await actions().write(record, user.id, true);
        if (written === undefined) throw reject(409, 'NO_MODEL', 'No model is set to write action messages: set the Action messages role (or the Context metadata role it borrows from) on the Models page.');
        return actions().view(record);
      },
    }));
}
