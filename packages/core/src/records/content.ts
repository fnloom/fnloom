/** Resources, sections and the search index, as the hub keeps them; and notifications. */
import { z } from 'zod';
import { ActorId, ApprovalId, NotificationId, PairingId, PushId, QualifiedName, RunId, SectionRuleId, SessionId, SystemName, Timestamp } from '../primitives.ts';
import { ContentRef, FormKind, ResourceLink, ResourceStat, ResourceUri, SectionKey, SectionMatch } from '../resources.ts';
import { ResourceSource } from '../resource-forms.ts';
import { ShareRule } from '../access.ts';
import { NotifyAction, NotifyAnswered, NotifyMeLink, NotifyUrgency } from '../notify-me.ts';

/** The hub's row for a resource. */
export const ResourceRecord = z.object({
  uri: ResourceUri,
  system: SystemName,
  stat: ResourceStat,
  links: z.array(ResourceLink),
  indexedVersion: z.string().optional(),
  sectioner: QualifiedName.optional(),
  /** Where it came from; absent means served by `system`. */
  source: ResourceSource.optional(),
  /** Its raw content in the hub's content store: the only copy for hub resources, a snapshot for system ones. */
  raw: ContentRef.optional(),
  /** The forms made from the current raw content, for the browser's badges. */
  forms: z.array(FormKind).optional(),
  /** The form sectioning, the index and the LLM read by default. */
  primary: FormKind.optional(),
  /**
   * A file the hub keeps for a person (an upload, something they made): whose it is. Absent on a file meant for everyone
   * (a web page, a context source's), on a system's resource, and on a kept file nobody can be named for.
   */
  owner: ActorId.optional(),
  /**
   * Who may see a file the hub keeps, besides its owner and the admins: `private` for a person's own until they share it.
   * A `private` file with no owner is the admins' alone. Absent on a system's resource (its roots say who sees it).
   */
  share: ShareRule.optional(),
  seenAt: Timestamp,
});
export type ResourceRecord = z.infer<typeof ResourceRecord>;

/** What can use a person's file, so that whoever sees it sees the file: a chat, a stored record everyone sees, a context item. */
export const FileUseKind = z.enum(['chat', 'record', 'context']);
export type FileUseKind = z.infer<typeof FileUseKind>;

/**
 * A person's file used by something others may see: a chat it was attached or read in, a shared record that names it or
 * was exported to it (a shared artifact), a context item that shows it. Whoever sees the `holder` now sees the file, so
 * unsharing or deleting the holder takes that away. Written only for a file whose owner put it there (`by`): naming
 * someone else's file gives nobody anything.
 */
export const FileUse = z.object({
  uri: ResourceUri,
  kind: FileUseKind,
  /** The chat's, record's or context item's id. */
  holder: z.string().min(1),
  by: ActorId,
  at: Timestamp,
});
export type FileUse = z.infer<typeof FileUse>;

/** A user's choice of sectioner for some resources. More specific matches win; a user's rule beats a system's default. */
export const SectionRule = z.object({ id: SectionRuleId, match: SectionMatch, sectioner: QualifiedName, setBy: ActorId });
export type SectionRule = z.infer<typeof SectionRule>;

/** What changed between two versions of a resource, by section key. Context made from changed sections goes stale. */
export const SectionDiff = z.object({
  uri: ResourceUri,
  from: z.string(),
  to: z.string(),
  added: z.array(SectionKey),
  changed: z.array(SectionKey),
  removed: z.array(SectionKey),
});
export type SectionDiff = z.infer<typeof SectionDiff>;

/**
 * What the hub indexes. A `contextSection` is one heading section of a context item's text, keyed
 * `<context name>#<section key>` (`IndexEntry.parent` names the item), so search covers content past the item's own
 * indexed text and says which section matched. An `image` is a picture: an image resource (keyed by its URI) or one a
 * context item shows (`<context name>#image:<hash>`, its `parent` the item). Its vector is in the image vector space,
 * and it is indexed only while one is set up (`IndexEntry.image` says where its picture is).
 *
 * A context item has two vectors: its `context` row's is its `embedding` (of its question, or of its content when it
 * has no question; `IndexEntry.embedText`), and its `contextContent` row's is its `contentEmbedding` (always of its
 * content). A `contextContent` row is never in the full-text index (the `context` row's text covers the question, the
 * `when` and the content); it is a part of its item (`parent`), searched by meaning when a search asks for
 * `semanticOver: 'content'`, and found as its item.
 *
 * An `event` is one stored hub event, keyed `event#<audience owner or ->#<id>` (`eventIndexKey`): every one is in the
 * full-text index, and only those of types that declare `search.embed` (and that the admin leaves embedded) get a
 * vector. An `eventType` is one type of the events catalog (keyed by its name), indexed like a fn so the catalog fn
 * finds types by meaning; never offered as a tool.
 */
export const INDEXED_KINDS = ['fn', 'context', 'section', 'message', 'type', 'example', 'record', 'contextSection', 'image', 'contextContent', 'event', 'eventType'] as const;
export const IndexedKind = z.enum(INDEXED_KINDS);
export type IndexedKind = z.infer<typeof IndexedKind>;

/** An indexed item. Vectors live in a table per embedder. */
export const IndexEntry = z.object({
  kind: IndexedKind,
  key: z.string(),
  system: SystemName.optional(),
  text: z.string(),
  /** What is embedded when it isn't `text` (a context item's question): words find `text`, meaning compares this. */
  embedText: z.string().optional(),
  /** Hash of `text` (and `embedText`), so unchanged items are not embedded again. */
  hash: z.string(),
  /** The `hash` of the text whose vector is stored; absent (or older) while the item waits for an embedder. */
  vectorHash: z.string().optional(),
  embedder: QualifiedName,
  updatedAt: Timestamp,
  /** The item a part belongs to (a `contextSection`'s context item), so its parts are found and dropped with it. */
  parent: z.string().optional(),
  /**
   * An `image` item's picture: the resource URI whose bytes are read when it is embedded, or the http(s) URL a context
   * item shows. Its `text` (a caption: names, alt text) is what words find.
   */
  image: z.string().optional(),
});
export type IndexEntry = z.infer<typeof IndexEntry>;

/** Which index found a hit: its words (full text), its meaning (vectors), or both. */
export const SEARCH_MATCHED_BY = ['words', 'meaning', 'both'] as const;
export const SearchMatchedBy = z.enum(SEARCH_MATCHED_BY);
export type SearchMatchedBy = z.infer<typeof SearchMatchedBy>;

/**
 * How each index scored a hit, beside the order the two make together (`store/hybrid.ts`):
 * - `combined`: the fused rank (reciprocal rank fusion of the two lists, as a share of the best possible, 1 = first);
 *   it orders the hits and never measures fit, since the first hit of any search scores 1 however poorly it fits.
 * - `words`: the full-text index's list: the hit's place in it (1 = best) and its score there (BM25 with its sign
 *   flipped, so higher is better; unbounded, and comparable only between hits of one search). Absent when the words
 *   didn't find it.
 * - `meaning`: the vector index: its similarity to the query (cosine, 0 to 1, the one measure of fit) and its place in
 *   the nearest list (1 = best; absent when only the words found it and its similarity was read after).
 * - `nicheWeight`: what the fns and context search multiplied the hit's `rank` by because it is niche material the
 *   query didn't name (`Niche`); its `rank` is then `combined × nicheWeight`. Absent when its rank was left as it was.
 */
export const SearchScores = z.object({
  combined: z.number().min(0).max(1),
  words: z.object({ position: z.number().int().min(1), score: z.number() }).optional(),
  meaning: z.object({ position: z.number().int().min(1).optional(), similarity: z.number().min(-1).max(1) }).optional(),
  nicheWeight: z.number().min(0).optional(),
});
export type SearchScores = z.infer<typeof SearchScores>;

/**
 * One search hit, from vectors, words, or both, with one field per meaning of its score (the fused rank and the
 * similarity are on different scales, so neither stands in for the other):
 * - `rank`: its place in this search's order as a share of the best (1 = first, falling with each place); always set,
 *   for ordering only, since the first hit of any search ranks 1 however poorly it fits.
 * - `similarity`: how close its meaning is to the query (cosine, 0 to 1), when the query's vector was searched and the
 *   item has a vector; the only measure of fit, so every threshold (suggestions, the graph contextor) reads it.
 */
export const SearchHit = z.object({
  kind: IndexedKind,
  key: z.string(),
  rank: z.number().min(0).max(1),
  similarity: z.number().min(-1).max(1).optional(),
  /** Which index found it: the words, the meaning, or both. */
  matched: SearchMatchedBy.optional(),
  /** Each index's own score and place for it, and the fused rank (`SearchScores`). */
  scores: SearchScores.optional(),
  /** The item it is a part of (`IndexEntry.parent`), for a `contextSection`. */
  parent: z.string().optional(),
  text: z.string(),
});
export type SearchHit = z.infer<typeof SearchHit>;

// ─── Notifications ────────────────────────────────────────────────────────────

/** Why someone is notified. */
export const NotificationReason = z.enum([
  'approval-needed', 'input-needed', 'config-needed', 'message', 'replied', 'turn-finished', 'turn-failed', 'pairing-requested', 'system-disconnected', 'spend-limit',
  /** A system kept going past what it declared and was paused. */
  'system-paused',
  /** A system told the admins something (`notifyAdmins`). */
  'system-notice',
  /**
   * A system told one person something: the person a run is for (`ctx.notify`), or the owner of one of its kinds'
   * fns (`ctx.runs.notify`), such as how a run it started went.
   */
  'system-message',
  /** Zero data retention is required and models the hub is set to use can't keep it (`zdr.ts`). */
  'zdr-models',
  /** The vault: an entry waits for a value, a host waits for an admin, a value was revealed or is due to be replaced. */
  'vault',
  /** Context: suggestions (proposals) wait for the person to accept, change or reject (`context-owners.ts`). */
  'context',
  /** Updates: a new version, a question from the installer, an action a release needs, an update finished or failed. */
  'update',
  /** A chat's agent told its person something (`hub/notify_me`, `notify-me.ts`). */
  'chat-notice',
]);
export type NotificationReason = z.infer<typeof NotificationReason>;

/** The most characters a notification's body holds: a longer one is clamped on a word boundary (`clamp`). */
export const NOTIFICATION_BODY = 160;

/** The most characters an `also` link's label holds: it is a button in the inbox and a push action. */
export const NOTIFICATION_ACTION_LABEL = 24;

/** The most characters a notification's `key` holds. */
export const NOTIFICATION_KEY = 200;

/**
 * A link to one of a system's declared pages (`/s/<system>/<segment>`), with more path after the segment (an item's
 * name) and a query (`?tab=history`). The hub checks the segment against the system's declared pages; a system writes
 * one from a page ref (`contract.page.item`), never a segment string.
 */
export const PageLink = z.object({
  system: SystemName,
  segment: z.string().min(1),
  path: z.array(z.string().min(1)).optional(),
  query: z.record(z.string(), z.string()).optional(),
}).strict();
export type PageLink = z.infer<typeof PageLink>;

/** Where a notification leads. */
export const NotificationLink = z.union([
  /** A chat; with `open`, a run, resource or message in it (`hub/notify_me`'s `link`). */
  z.object({ session: SessionId, open: NotifyMeLink.optional() }),
  z.object({ approval: ApprovalId }),
  z.object({ pairing: PairingId }),
  z.object({ run: RunId }),
  z.object({ system: SystemName }),
  z.object({ page: PageLink }),
  /** The admin models page, with its query (`{ tab: 'roles', role: 'decide' }`). */
  z.object({ models: z.record(z.string(), z.string()) }),
  /**
   * A vault entry's page; with `target`, its set form for the shared value or the person's own, or (`hosts`) the hosts
   * a fn asked for that wait for an admin.
   */
  z.object({ vault: z.string().min(1), target: z.enum(['shared', 'mine', 'hosts']).optional() }),
  /** The Context page (`context: ''`) or one item's page, on a tab (`review`, `history`). */
  z.object({ context: z.string(), tab: z.enum(['review', 'history']).optional() }),
  /** Admin › Budgets, where a budget (its id) is raised: one the hub's own work reached. */
  z.object({ budget: z.string().min(1) }),
  /** Settings › Updates. */
  z.object({ updates: z.literal('settings') }),
  /** A context source on the Context page's Sources tab (`context-sources.ts`): one that paused at its budget, or holds files. */
  z.object({ source: z.string().regex(/^csr_.+$/) }),
]);
export type NotificationLink = z.infer<typeof NotificationLink>;

/** How a notification went, for its inbox icon: it went well, it failed, or it only says something. */
export const NotificationTone = z.enum(['ok', 'failed', 'info']);
export type NotificationTone = z.infer<typeof NotificationTone>;

/** A notification's second link, with its label: a button in the inbox and an action on the push (`History`). */
export const NotificationAlso = z.object({ label: z.string().min(1).max(NOTIFICATION_ACTION_LABEL), link: NotificationLink });
export type NotificationAlso = z.infer<typeof NotificationAlso>;

/** An inbox item; pushed (web push) when the user isn't looking. */
export const Notification = z.object({
  id: NotificationId,
  user: ActorId,
  reason: NotificationReason,
  title: z.string(),
  body: z.string(),
  link: NotificationLink,
  read: z.boolean(),
  pushed: z.boolean(),
  /**
   * What became of the thing it asked for, once nobody needs to act on it any more (`Approved`, `Timed out`,
   * `Connected`); such a notification is read, and stays as a record of what happened.
   */
  resolved: z.string().optional(),
  /** How it went, for the inbox icon; absent is `info`. */
  tone: NotificationTone.optional(),
  /** A second link with its label, shown as a button in the inbox and as a push action. */
  also: NotificationAlso.optional(),
  /**
   * A later notification to the same person with the same key replaces this one while it is unread, in the inbox and
   * on the phone (the key is the push's tag), so a run that repeats leaves one item, not forty.
   */
  key: z.string().min(1).max(NOTIFICATION_KEY).optional(),
  /** How urgent it is (`hub/notify_me`): the Inbox marks a `high` one and quietens a `low` one; absent is `normal`. */
  urgency: NotifyUrgency.optional(),
  /** Buttons it offers (`hub/notify_me`): a press is sent into its chat as the person's message. */
  actions: z.array(NotifyAction).optional(),
  /** It offers a text reply (`hub/notify_me`): the reply page sends it into its chat. */
  reply: z.literal(true).optional(),
  /** Its answer, once given (a button or a reply): no other is taken. */
  answered: NotifyAnswered.optional(),
  createdAt: Timestamp,
});
export type Notification = z.infer<typeof Notification>;

/** A browser's web push subscription (VAPID; the hub sends pushes itself). */
export const PushSubscription = z.object({
  id: PushId,
  user: ActorId,
  endpoint: z.url(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
  device: z.string(),
  createdAt: Timestamp,
});
export type PushSubscription = z.infer<typeof PushSubscription>;
