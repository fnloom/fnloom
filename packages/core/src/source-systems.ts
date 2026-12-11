/**
 * Source kinds a system offers (manifest `sources`): a system can bring a kind of context source (a Drive folder, a
 * repository, a SharePoint library) the way it brings fns and pages. The hub treats it like a built-in kind: the
 * add-source picker, syncs, the cursor and pausing all work the same; the hub lists and reads through the system.
 *
 * The system's server answers, per kind it declares:
 * - `sourceList`: one page of the source's files (with `page` from the last answer, until it gives no `next`), from the
 *   source's `cursor` when it has one (only the changes; `incremental`), and the new cursor on the last page;
 * - `sourceRead`: one file's bytes (inline when small, else a content ref the hub fetches with `content`);
 * - `sourceChoices`: the values to pick from for one of its location fields (the folders, repositories, branches);
 * - `sourceWatch` (optional, a kind with `live`): watch the service's change feed for a source and send the hub
 *   `sourceChanged` on a change; it asks the hub for a fresh token with `sourceToken` while it watches.
 *
 * A kind that signs in (`connect`) gets the source's connection as a fresh `ProviderToken` on every call; the hub
 * refreshes it (through fnloom Connect or its own OAuth client). A system that finds the token refused answers
 * `CONNECTION_NEEDED` (`ConnectionNeeded` in the SDK), and the source pauses with why `connection`.
 */
import { z } from 'zod';
import { ProviderToken } from './connect-providers.ts';
import { ContextSourceId, ListedFile, SourceLocation } from './context-sources.ts';
import { SourceKind } from './source-kinds.ts';
import { PickOption } from './pickers.ts';
import { ContentRef } from './resources.ts';

/** The source a call is about: its id, where it points, and its change token. */
export const SourceTarget = z.object({
  id: ContextSourceId,
  location: SourceLocation,
  cursor: z.string().max(4000).optional(),
});
export type SourceTarget = z.infer<typeof SourceTarget>;

/** What every source call carries: the kind, the source, and (a kind that signs in) a fresh token for its connection. */
export const SourceCall = z.object({
  kind: SourceKind,
  source: SourceTarget,
  connection: ProviderToken.optional(),
});
export type SourceCall = z.infer<typeof SourceCall>;

/** Hub → system: one page of a source's files (`page` from the last answer's `next`). */
export const SourceListRequest = SourceCall.extend({ page: z.string().max(4000).optional() });
export type SourceListRequest = z.infer<typeof SourceListRequest>;

/**
 * A page of files. `next`: there are more, ask again with it. `cursor`: the change token to start from next time (on
 * the last page). `incremental`: only what changed since the given cursor (a full listing marks what it didn't list as gone).
 */
export const SourceListAnswer = z.object({
  files: z.array(ListedFile).max(1000),
  next: z.string().max(4000).optional(),
  cursor: z.string().max(4000).optional(),
  incremental: z.boolean().optional(),
});
export type SourceListAnswer = z.infer<typeof SourceListAnswer>;

/** Hub → system: one file's bytes, at most `maxBytes` (a larger file is refused, not cut). */
export const SourceReadRequest = SourceCall.extend({
  file: z.object({ path: z.string().min(1).max(2000), externalId: z.string().max(500).optional() }),
  maxBytes: z.number().int().min(1),
  /** What this sync may still read in all; the hub stops the sync past it (it counts every read itself). */
  maxTotalBytes: z.number().int().min(0).optional(),
  /**
   * The cursor this sync's listing ended on (its last page's `cursor`): the state the files being read were listed at
   * (a commit). Read at it, not at `source.cursor` (the last sync's). It travels with every read, so a system that
   * restarted mid-sync still reads what was listed. Absent: no listing gave one; read the latest.
   */
  listedAt: z.string().max(4000).optional(),
});
export type SourceReadRequest = z.infer<typeof SourceReadRequest>;

/** The most bytes a read answers inline (base64); larger ones come as a content ref. */
export const SOURCE_INLINE_MAX = 256 * 1024;

/** A file's bytes: inline (base64), or a ref the hub fetches with `content`. */
export const SourceReadAnswer = z.object({
  mime: z.string().max(200),
  bytes: z.union([z.object({ inline: z.string() }), z.object({ ref: ContentRef })]),
});
export type SourceReadAnswer = z.infer<typeof SourceReadAnswer>;

/** Hub → system: the values for one location field, given the fields filled so far (no source yet: the wizard asks). */
export const SourceChoicesRequest = z.object({
  kind: SourceKind,
  field: z.string().min(1).max(60),
  location: SourceLocation,
  connection: ProviderToken.optional(),
  /** A tree's level: the `value` of the choice opened (a folder); absent: the top. */
  parent: z.string().max(2000).optional(),
});
export type SourceChoicesRequest = z.infer<typeof SourceChoicesRequest>;

/** One value to pick; `more`: it has values inside (a folder with folders), which the wizard opens with it as `parent`. */
/**
 * `link`: not a value but a page to open (https), where the person makes more values available: Google Drive signed in
 * through fnloom.com reads only the files picked for it, so its first choice opens fnloom.com's Drive picker. The
 * wizard shows it as a link that opens in a new tab, and lists the choices again when the tab gets focus back.
 */
export const SourceChoice = PickOption.extend({ more: z.boolean().optional(), link: z.url({ protocol: /^https$/ }).max(2000).optional() });
export type SourceChoice = z.infer<typeof SourceChoice>;

export const SourceChoicesAnswer = z.object({ options: z.array(SourceChoice).max(1000) });
export type SourceChoicesAnswer = z.infer<typeof SourceChoicesAnswer>;

/** Hub → system: start or stop watching a source's change feed (a kind that offers `live`). */
export const SourceWatchRequest = SourceCall.extend({ on: z.boolean() });
export type SourceWatchRequest = z.infer<typeof SourceWatchRequest>;

/** System → hub: a watched source changed at the service (`sourceChanged`): the hub syncs it soon. */
export const SourceChanged = z.object({ source: ContextSourceId });
export type SourceChanged = z.infer<typeof SourceChanged>;

/** System → hub: a fresh token for a source it watches (`sourceToken`). */
export const SourceTokenRequest = z.object({ source: ContextSourceId });
export type SourceTokenRequest = z.infer<typeof SourceTokenRequest>;
