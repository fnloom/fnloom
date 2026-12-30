/**
 * The kinds of context source, and what a system declares for a kind it offers (manifest `sources`). Kept apart from
 * `context-sources.ts` (sources, ledger, syncs) so the manifest can name them without importing the whole of it.
 */
import { z } from 'zod';
import { CapabilityName } from './capabilities.ts';
import { ProviderConnect } from './connect-providers.ts';

/**
 * Every kind of source, in the order they are built (zip, files, local folder, the cloud ones, then folders on a machine
 * the fs system serves).
 */
export const SOURCE_KINDS = ['zip', 'files', 'local-folder', 'google-drive', 'sharepoint', 'github', 'gitlab', 'dropbox', 'fs', 'zendesk'] as const;
export const SourceKind = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof SourceKind>;

/** A schedule mode a kind supports. */
export const SourceScheduleMode = z.enum(['manual', 'periodic', 'live']);
export type SourceScheduleMode = z.infer<typeof SourceScheduleMode>;

/**
 * One field of a source's location (`ContextSourceRecord.location`) the add-source wizard asks for: the repository, the
 * branch, the folder. `pick`: the system offers its values (`sourceChoices`), given the fields before it. `multiple` (a
 * `pick` field): the person may choose several values (several folders); the location keeps them one per line
 * (`locationValues` reads them back).
 */
export const SourceLocationField = z.object({
  name: z.string().min(1).max(60).regex(/^[a-z][a-zA-Z0-9]*$/, 'a field name is camelCase letters and digits'),
  label: z.string().min(1).max(80),
  hint: z.string().max(300).optional(),
  required: z.boolean().optional(),
  pick: z.boolean().optional(),
  multiple: z.boolean().optional(),
});
export type SourceLocationField = z.infer<typeof SourceLocationField>;

/** How a kind's sources sign in: the provider, its scopes, and whether a pasted token (and a base URL) will do. */
export const SourceConnect = ProviderConnect;
export type SourceConnect = ProviderConnect;

/** The most values one `multiple` location field keeps. */
export const LOCATION_VALUES_MAX = 50;

/** The values of a location field, one per line (a `multiple` field's), trimmed, empty lines left out. */
export function locationValues(value: string | undefined): string[] {
  return (value ?? '').split('\n').map((one) => one.trim()).filter((one) => one !== '').slice(0, LOCATION_VALUES_MAX);
}

/** The location field the hub adds first for a kind whose sources each use one instance of its system (`perInstance`). */
export const INSTANCE_FIELD = 'instance';

/**
 * The file rules a new source of a kind starts with (the wizard's Files step), before the person changes them: the file
 * types, and the names and folders it leaves out (`node_modules`, `*.log`). Checked as `SourceRules` when the source is added.
 */
export const SourceStartRules = z.object({
  types: z.array(z.string().min(1).max(20)).max(100).optional(),
  exclude: z.array(z.string().min(1).max(500)).max(200).optional(),
  dirsExclude: z.array(z.string().min(1).max(500)).max(200).optional(),
});
export type SourceStartRules = z.infer<typeof SourceStartRules>;

/** A kind of source a system offers (manifest `sources`, by kind). */
export const SourceKindDecl = z.object({
  label: z.string().min(1).max(80),
  about: z.string().max(500),
  /** The picker's icon for it (an icon name of the app's set: `folder`, `code`, `cloud`); absent: the kind's own. */
  icon: z.string().min(1).max(40).optional(),
  schedules: z.array(SourceScheduleMode).min(1),
  /** How its sources sign in; absent: they don't (a public service). */
  connect: SourceConnect.optional(),
  /** A capability the hub must have on (an edition's: `context.sources`, `context.sources-company`); absent: every hub. */
  capability: CapabilityName.optional(),
  /** What the wizard asks for, in order (each goes in the source's `location`). */
  location: z.array(SourceLocationField).max(8).optional(),
  /**
   * Its sources each use one instance of the system (a system with many, like fs on several machines): the hub asks
   * which first (`location.instance`, among the instances the person may use) and sends every call for the source to
   * that instance. The values of its `pick` fields start with one of that instance's root names (`notes/2026`), so the
   * hub keeps a person to the roots they may see.
   */
  perInstance: z.boolean().optional(),
  /** The file rules a new source starts with; absent: documents and text. */
  startRules: SourceStartRules.optional(),
});
export type SourceKindDecl = z.infer<typeof SourceKindDecl>;

/** A system's source kinds, by kind. */
export const SourceKindDecls = z.partialRecord(SourceKind, SourceKindDecl);
export type SourceKindDecls = z.infer<typeof SourceKindDecls>;

