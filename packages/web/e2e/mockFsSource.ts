/**
 * The mock hub's fs source kind: folders on a machine, from one of two fs instances (a laptop, and a server that is
 * not connected), with a small tree of folders under each root, for the add-source wizard's instance and folder pickers.
 */
import { SystemName, type SourceChoice, type SourceKindInfo } from '@fnloom/core';

/** The fs kind as the hub lists it: per instance, several folders, and its starting exclusions. */
export const FS_KIND: SourceKindInfo = {
  kind: 'fs', label: 'Folders on a machine', about: 'Folders an fs instance serves: pick the machine, then folders under its roots. Kept in step as files change; secrets and gitignored files stay out.',
  listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: true, system: SystemName.parse('fs'), icon: 'folder', perInstance: true,
  location: [
    { name: 'instance', label: 'Instance', hint: 'Which fs instance its files come from.', required: true, pick: true },
    { name: 'folders', label: 'Folders', hint: 'Folders under the instance\'s roots; everything inside each is listed.', required: true, pick: true, multiple: true },
  ],
  startRules: { types: ['documents', 'text', 'data', 'code'], exclude: ['**/node_modules/**', '*.log', '*.lock', 'package-lock.json', '*.min.js', '*.map'], dirsExclude: [] },
};

/** The folders under each folder, by its value. */
const TREE: Readonly<Record<string, readonly string[]>> = {
  projects: ['harness', 'garden-planner', 'recipes'],
  'projects/harness': ['docs', 'packages', 'scripts'],
  'projects/harness/docs': ['plans', 'reference'],
  notes: ['2025', '2026'],
};

/** The choices for the fs kind's fields: its instances, then a level of folders (the roots at the top). */
export function fsChoices(field: string, parent: string | undefined): SourceChoice[] {
  if (field === 'instance') {
    return [
      { value: 'laptop', label: 'laptop', hint: 'On BagEnd, roots: "projects" E:/projects (writable), "notes" E:/notes (read-only)' },
      { value: 'server', label: 'server', hint: 'Home server · Not connected now' },
    ];
  }
  if (parent === undefined) {
    return [{ value: 'projects', label: 'projects', hint: 'E:/projects', more: true }, { value: 'notes', label: 'notes', hint: 'E:/notes (read-only)', more: true }];
  }
  return (TREE[parent] ?? []).map((name) => ({ value: `${parent}/${name}`, label: name, more: true }));
}
