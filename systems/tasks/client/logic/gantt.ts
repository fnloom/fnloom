/**
 * The Gantt page's binding of `tasks/table` to the widgets timeline: every channel bound by name (the lane channel
 * would otherwise take any text column), and a `group` column added so rows sit under their top task (the widgets
 * gantt heads a group with the row whose id names it, one level deep): a task with children heads its own group, and
 * every task under it, however deep, is listed in it, in plan order.
 */
import type { ResultTable, VisualBinding } from '@fnloom/core';

/** The timeline's channels, bound to `tasks/table`'s columns (and the `group` column `withGroups` adds). */
export const GANTT_BINDING: VisualBinding = {
  start: ['start'], end: ['end'], label: ['task'],
  id: ['id'], dependsOn: ['depends_on'], critical: ['critical'], progress: ['progress'], due: ['due'], group: ['group'],
};

/** The table with a `group` column: each row's top task's id (null for a top task, and for a task alone). */
export function withGroups(table: ResultTable): ResultTable {
  const at = (name: string) => table.columns.findIndex((column) => column.name === name);
  const idAt = at('id');
  const parentAt = at('parent');
  if (idAt < 0 || parentAt < 0) { return table; }
  const parentOf = new Map<string, string>();
  for (const row of table.rows) {
    const id = row[idAt]; const parent = row[parentAt];
    if (typeof id === 'string' && typeof parent === 'string') { parentOf.set(id, parent); }
  }
  const topOf = (id: string): string => {
    const seen = new Set<string>();
    let at2 = id;
    for (let up = parentOf.get(at2); up !== undefined && !seen.has(up); up = parentOf.get(at2)) { seen.add(at2); at2 = up; }
    return at2;
  };
  // the rows of a group together, its head first, in the table's order otherwise
  const rows = table.rows.map((row) => {
    const id = row[idAt];
    const group = typeof id === 'string' && parentOf.has(id) ? topOf(id) : null;
    return [...row, group];
  });
  const groupAt = table.columns.length;
  const first = new Map<string, number>();
  const keyOf = (row: readonly unknown[], i: number): string => { const group = row[groupAt]; const id = row[idAt]; return typeof group === 'string' ? group : typeof id === 'string' ? id : String(i); };
  rows.forEach((row, i) => { const key = keyOf(row, i); if (!first.has(key)) { first.set(key, i); } });
  const ordered = rows.map((row, i) => ({ row, i })).sort((a, b) => (first.get(keyOf(a.row, a.i)) ?? 0) - (first.get(keyOf(b.row, b.i)) ?? 0) || a.i - b.i).map(({ row }) => row);
  return { ...table, columns: [...table.columns, { name: 'group', label: 'Group', kind: 'text', nullable: true }], rows: ordered };
}
