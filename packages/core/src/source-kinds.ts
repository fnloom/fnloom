/**
 * The kinds of context source, and what a system declares for a kind it offers (manifest `sources`). Kept apart from
 * `context-sources.ts` (sources, ledger, syncs) so the manifest can name them without importing the whole of it.
 */
import { z } from 'zod';
import { CapabilityName } from './capabilities.ts';
import { ProviderConnect } from './connect-providers.ts';

/** Every kind of source, in the order they are built (zip, files, local folder, then the cloud ones). */
export const SOURCE_KINDS = ['zip', 'files', 'local-folder', 'google-drive', 'sharepoint', 'github', 'gitlab', 'dropbox'] as const;
export const SourceKind = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof SourceKind>;

/** A schedule mode a kind supports. */
export const SourceScheduleMode = z.enum(['manual', 'periodic', 'live']);
export type SourceScheduleMode = z.infer<typeof SourceScheduleMode>;

/**
 * One field of a source's location (`ContextSourceRecord.location`) the add-source wizard asks for: the repository, the
 * branch, the folder. `pick`: the system offers its values (`sourceChoices`), given the fields before it.
 */
export const SourceLocationField = z.object({
  name: z.string().min(1).max(60).regex(/^[a-z][a-zA-Z0-9]*$/, 'a field name is camelCase letters and digits'),
  label: z.string().min(1).max(80),
  hint: z.string().max(300).optional(),
  required: z.boolean().optional(),
  pick: z.boolean().optional(),
});
export type SourceLocationField = z.infer<typeof SourceLocationField>;

/** How a kind's sources sign in: the provider, its scopes, and whether a pasted token (and a base URL) will do. */
export const SourceConnect = ProviderConnect;
export type SourceConnect = ProviderConnect;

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
});
export type SourceKindDecl = z.infer<typeof SourceKindDecl>;

/** A system's source kinds, by kind. */
export const SourceKindDecls = z.partialRecord(SourceKind, SourceKindDecl);
export type SourceKindDecls = z.infer<typeof SourceKindDecls>;

