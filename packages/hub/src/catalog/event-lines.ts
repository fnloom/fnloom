/**
 * A system's `basics` context item lists the events it emits (events plan §12): generated from its declarations as the
 * manifest is imported, so the contextor finds "mail received" when someone asks "when an email comes in…", and the
 * lines never drift from what the system declares. Only a system that declares both a `basics` item and events gets
 * them; the item's own text comes first, untouched, and the events follow under their own heading. Record events (one
 * per stored type and change, `<Type>.created|updated|removed`) are named in one line rather than listed.
 */
import { qualify, type ContextDecl, type EventDecl, type Manifest } from '@fnloom/core';

/** The local name of the item the event lines join. */
export const BASICS = 'basics';
/** The heading the lines go under (also how an older copy of them is found and replaced). */
export const EVENTS_HEADING = '## Events it records';
/** The most events named (the item is often injected into every chat, so the lines stay short); the rest are counted. */
const MOST = 30;

/** The event lines of a system's declarations (none when it declares no events). */
export function eventLines(system: Manifest['name'], emits: readonly EventDecl[], storesRecords: boolean): string | undefined {
  if (emits.length === 0) return undefined;
  const listed = [...emits].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MOST);
  const names = listed.map((decl) => `\`${qualify(system, decl.name)}\``).join(', ');
  const more = emits.length > listed.length ? ` and ${String(emits.length - listed.length)} more` : '';
  const records = storesRecords ? ` Its stored records record \`${system}/<Type>.created\`, \`.updated\` and \`.removed\` too.` : '';
  return [
    EVENTS_HEADING,
    '',
    `${names}${more}.${records} A trigger (triggers/make_trigger) reacts to them; hub/events_search finds them; hub/event_type shows one in full.`,
  ].join('\n');
}

/** A system's manifest with its `basics` item's event lines generated (as it is unless it has both). */
export function withEventLines(manifest: Manifest): Manifest {
  const lines = eventLines(manifest.name, manifest.emits ?? [], manifest.types.some((type) => type.records !== undefined));
  const at = manifest.context.findIndex((decl) => decl.name === BASICS);
  const basics = manifest.context[at];
  if (lines === undefined || basics === undefined) return manifest;
  // an older copy of the lines (a re-import of the stored manifest) is replaced, never doubled
  const had = basics.content ?? '';
  const own = had.split(`\n\n${EVENTS_HEADING}`)[0] ?? had;
  const content = own.trim() === '' ? lines : `${own.trimEnd()}\n\n${lines}`;
  if (content === basics.content) return manifest;
  const context: ContextDecl[] = [...manifest.context];
  context[at] = { ...basics, content };
  return { ...manifest, context };
}
