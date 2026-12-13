/**
 * Keeping a fn's table result as a widget (the widgets system's Save, `widgets/save_widget`), the same way wherever it
 * is offered (the Data page's Ask, a chat's result card, a run's page): the fn as its source, each value the run used a
 * control opening on it, the visual shown first (its family, style and the bindings it was drawn with), then the table,
 * paged when the result came a window at a time. Offered only while the widgets system is live, and only for a plain
 * table a fn returned that it may read again (not a write's rows, not a widget's own result, not pasted data).
 */
import { humanize, QualifiedName, splitName, type ChatCapabilities, type Json, type PagingArgs, type VisualBinding } from '@fnloom/core';
import { z } from 'zod';
import type { VisualChoice } from '../results/visuals.ts';

/** Keep a widget (the widgets system's Save). */
export const SAVE_WIDGET_FN = QualifiedName.parse('widgets/save_widget');
/** The widgets system, whose page lists saved widgets. */
export const WIDGETS_SYSTEM = 'widgets';
/** The paging args a source that pages takes (the widgets' pager drives them, so they are no control). */
export const WIDGET_PAGING: PagingArgs = { offset: 'offset', limit: 'limit' };
/** The 3-dot menu item's value. */
export const SAVE_WIDGET_ITEM = 'save-widget';

/** The visual a widget opens on: the one shown, its style and the bindings it was drawn with. */
export interface WidgetLook extends VisualChoice {
  readonly bind?: VisualBinding | undefined;
}

/** What a widget keeps: its source fn, its title, what it is, the values it ran with, the visual shown and whether it pages. */
export interface WidgetSource {
  readonly fn: QualifiedName;
  readonly title: string;
  readonly about: string;
  readonly params: Readonly<Record<string, Json>>;
  readonly visual: WidgetLook;
  readonly pages: boolean;
  /** The widget's own name (letters, digits and `_`); from the fn when absent. */
  readonly name?: string | undefined;
}

/** A fn's own name, without its system and a saved query's `data.` (`hub/data.open_tasks_by_board` is `open_tasks_by_board`). */
export function sourceName(fn: QualifiedName): string {
  const { local } = splitName(fn);
  return local.startsWith('data.') ? local.slice('data.'.length) : local;
}

/** A widget's name from words or a name (letters, digits and `_` only; it starts with a letter or `_`). */
export function widgetNameOf(text: string): string {
  const name = text.trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  if (name === '') { return 'widget'; }
  return /^[A-Za-z_]/.test(name) ? name : `q_${name}`;
}

/** A widget's name from its source fn's (`hub/data.tasks.Task_countByStatus` is `tasks_Task_countByStatus`). */
export function widgetName(fn: QualifiedName): string {
  const name = sourceName(fn).replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(name) ? name : `q_${name}`;
}

/** The title a widget is offered under: the result's own title, else its fn's name in words ("Tasks per state"). */
export function suggestedTitle(title: string, fn: QualifiedName): string {
  const named = title.trim();
  const plain = named === '' || named === fn || named === humanize(splitName(fn).local);
  return plain ? humanize(sourceName(fn)) : named;
}

/** The values a run used, as a widget's controls read them: an object's entries, without the paging args when it pages. */
export function runParams(args: Json | undefined, pages: boolean): Record<string, Json> {
  if (args === null || args === undefined || typeof args !== 'object' || Array.isArray(args)) { return {}; }
  const paging = new Set<string>(pages ? [WIDGET_PAGING.offset, WIDGET_PAGING.limit] : []);
  return Object.fromEntries(Object.entries(args).filter(([name]) => !paging.has(name)));
}

/**
 * `widgets/save_widget`'s args: the fn as its source, each value it ran with a control opening on it, the visual shown
 * first with its bindings (then the table, always there), paged when the source pages.
 */
export function saveWidgetArgs(widget: WidgetSource): Json {
  const bind = widget.visual.bind ?? {};
  const shown = { visual: widget.visual.visual, style: widget.visual.style ?? widget.visual.visual, bind: { ...bind } };
  const visuals = widget.visual.visual === 'table' ? [shown] : [shown, { visual: 'table', style: 'table', bind: {} }];
  const params = runParams(widget.params, widget.pages);
  const args = Object.fromEntries(Object.entries(params).map(([name, value]) => [name, { show: 'control', default: { literal: value } }]));
  return {
    name: widget.name ?? widgetName(widget.fn),
    description: widget.about === '' ? `${widget.title}, from ${widget.fn}.` : widget.about,
    spec: { title: widget.title, source: widget.fn, visuals, args, presets: [], ...(widget.pages ? { paging: { ...WIDGET_PAGING } } : {}) },
  };
}

/** The saved widget's fn, from `widgets/save_widget`'s answer. */
export function savedWidgetOf(output: Json | undefined): QualifiedName | undefined {
  const parsed = z.object({ fn: QualifiedName }).safeParse(output);
  return parsed.success ? parsed.data.fn : undefined;
}

/** Whether the widgets system is live here: connected, on (in this chat) and not waiting for an admin's review. */
export function widgetsLive(caps: Pick<ChatCapabilities, 'systems'> | undefined): boolean {
  const system = caps?.systems.find((s) => s.name === WIDGETS_SYSTEM);
  return system !== undefined && system.status === 'connected' && system.enabled && system.held !== true;
}
