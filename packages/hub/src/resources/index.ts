/**
 * The resources module (resources lane): the hub's own resources, raw content and converted forms, reading any form
 * for people and LLMs, resources as message content, and context made from resources or written as memory.
 *
 * - **Raw content** of every resource the hub has read lives in the content store (`api`'s `ContentStore` over an
 *   ayepi `FileStore`): files under the data folder by default, or the hub's database (`FNLOOM_CONTENT_AT=database`,
 *   `@ayepi/sqlite`'s `sqliteFiles` on the `content_blobs` table, beside the store but outside `HUB_TABLES`;
 *   `openContentFiles` chooses).
 *   Hub resources (`hub://resources/…`: uploads, fetched pages, fn outputs) live only there; system resources keep a
 *   snapshot of what their system served, refetched when its version changes.
 * - **Forms** are made once per raw hash, kind and converter (`FormRecord`), by one job per key at a time, with the
 *   shared `@aeye/resources` registry (`Converters`) or a model through the hub (`FormModels`: descriptions, text in
 *   images, transcripts). Sectioning and the index read the primary form (the router's `primary`).
 * - **Context** made from a resource is one item per section (a `next` chain for long ones) under a resource-level
 *   parent, with `about` links back, named so re-running updates instead of duplicating. Memory is written the same
 *   way, under `memory/`.
 *
 * Every operation here is what both a web endpoint (`resourcesSlice`, `contextSlice`) and a hub fn
 * (`hub/resource_read`, `hub/remember`, …) run, so the chat LLM sees and does what the browser does. Tunables are the
 * `resourcesEnv` slice (`env.ts`).
 */
import type {
  ActorId, ContentRef, ContextFromResourceArgs, ContextFromResourceResult, ContextItemView, ContextLink, ContextQuery, ContextRecord, ConvertedVersion,
  DeclarableRelation, FormKind, FormRecord, LinkTarget, LlmContentPart, MadeFormKind, ModelCallId, ModelInfo, Page, QualifiedName, RememberArgs, UpdateMemoryArgs,
  ResourceForms, ResourceImportArgs, ResourcePage, ResourceQuery, ResourceReadArgs, ResourceReadResult, ResourceRecord, ResourceSource, ResourceUri, RunId, Section, SectionKey,
  SessionId, ContextProposalId, ForgetResult, RememberResult, ContextGroupId, ContextSourceId, NewContextStatus,
} from '@fnloom/core';
import type { PrimaryText } from '../index/index.ts';
import type { FileUses } from './uses.ts';
import type { ContextQuestions } from '../questions/index.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import type { ContextSweeper } from '../context-owners/sweep.ts';
import type { ContextFolders } from '../context-owners/folder.ts';
import type { GroupDeletion } from '../context-owners/delete.ts';
import type { ContextInsight } from '../context-insight/index.ts';
import type { ContextSources } from '../sources/service.ts';

/** Who asks, so reads and writes are checked and attributed (and model-made forms are charged to the run). */
export interface Asking {
  readonly actor: ActorId;
  readonly run?: RunId;
  readonly session?: SessionId;
  /** Whether the asker is an admin, who alone may set the options that reach everyone (`inject` on hub-made context, `command` on shared context). */
  readonly admin?: boolean;
  /** The asker's IANA time zone: their days for the date grouping and upload folders (the hub's default when absent). */
  readonly timeZone?: string;
}

/** The hub's own resources under `hub://resources/`. */
export interface ResourceLibrary {
  /** A URL (through the web system when it is connected, a plain fetch otherwise) or uploaded content into a hub resource. */
  /**
   * `trusted`: the content was handed over by the hub's own code or a system, not named by a person or a model, so it
   * isn't checked as theirs to give.
   */
  import(args: ResourceImportArgs, who: Asking, options?: { readonly trusted?: boolean }): Promise<ResourceRecord>;
  /** A fn's output (an attachment, a generated image, a recording) kept as a hub resource. */
  keep(input: { content: ContentRef; name: string; run: RunId; fn: QualifiedName }): Promise<ResourceRecord>;
  /**
   * Build 5: keep content the hub made itself at `path/name` (a person's browser log), replacing what was kept there
   * before (a new version of the same file).
   */
  keepMade(input: { content: ContentRef; path: string; name: string; source: ResourceSource }, who: Asking): Promise<ResourceRecord>;
  rename(uri: ResourceUri, name: string, who: Asking): Promise<ResourceRecord>;
  /** Hub resources only; refused with the count of what still refers to it unless nothing does. */
  remove(uri: ResourceUri, who: Asking): Promise<{ deleted: boolean; referencedBy: number }>;
  /**
   * A page of the resources the hub knows (hub and system ones) that `seen` lets through (the asker's access, and an
   * MCP's reach; asked for many at once), with the groups' counts over those alone.
   */
  browse(query: ResourceQuery, who: Asking, seen: (uris: readonly string[]) => Promise<ReadonlySet<string>>): Promise<ResourcePage>;
}

/** Converting raw content with `@aeye/resources` (the shared registry). A seam for tests. */
export interface Converters {
  /** The resource type (`markdown`, `pdf`, `excel`) of a location and media type, as the registry detects it. */
  typeOf(location: string, mime?: string): string | undefined;
  /**
   * The ids of the converters that would convert a type now, first tried first. A stored converted form made by
   * another converter (an older version of one) is out of date and is made again.
   */
  current(type: string): readonly string[];
  /** The LLM-ready version of some bytes named `name` at `location`, or undefined when the raw form is LLM-ready already. */
  convert(input: { bytes: Uint8Array; type: string; location: string; name: string; mime?: string }): Promise<{ version: ConvertedVersion; converter: string } | undefined>;
  /** Sections of a converted version (`registry.sectionVersion`), each marked with the version's kind as its form. */
  sections(version: ConvertedVersion): Section[];
}

/** What a model-made form is made from: the raw content, its bytes and its name. */
export interface MadeFormInput {
  readonly raw: ContentRef;
  readonly bytes: Uint8Array;
  readonly name: string;
}

/** A model-made form's text, the model that made it, and its call record when there is one. */
export interface MadeForm {
  readonly text: string;
  readonly model: string;
  readonly call?: ModelCallId;
}

/** Forms a model makes through the hub (descriptions, text in images, transcripts), each a recorded model call. A seam for tests. */
export interface FormModels {
  /** The model a kind of form would be made with now, or undefined when its role is off (or the kind isn't made by a model here). */
  model(kind: MadeFormKind): Promise<string | undefined>;
  /** Make one. Refused when the role is off or the content isn't what the kind reads (an image, a recording). */
  make(kind: MadeFormKind, input: MadeFormInput, who: Asking, signal?: AbortSignal): Promise<MadeForm>;
  /** Ask the `describe` role's vision model a question about an image. Refused when no image model is set up or it isn't an image. */
  ask(question: string, input: MadeFormInput, who: Asking, signal?: AbortSignal): Promise<MadeForm>;
}

/** Forms of raw content: made once per key, looked up by hash. */
export interface FormService {
  /**
   * A resource's record with its raw content in the store: a hub resource as it is, a system resource's snapshot
   * fetched again from its system when missing or its version changed.
   */
  snapshot(uri: ResourceUri, who: Asking): Promise<ResourceRecord & { readonly raw: ContentRef }>;
  /** A resource's record, the forms made from its current raw content, and the ones that could be made. */
  forms(uri: ResourceUri, who: Asking): Promise<ResourceForms>;
  /** A form, made now if it doesn't exist (two callers wait on one job). Model-made forms are charged to `who.run`. */
  ensure(uri: ResourceUri, kind: FormKind, who: Asking): Promise<FormRecord>;
  /**
   * The text the LLM, sectioning and the index read: the primary form's (made now when it is a converted one, or a
   * model-made one when `make` allows), or the raw text.
   */
  primary(uri: ResourceUri, who: Asking, options?: { make?: boolean; signal?: AbortSignal }): Promise<PrimaryText>;
  /** What is wrong with a snapshot's file, when converting it said so (a password, an old format), in words for a person. */
  problem(record: ResourceRecord & { readonly raw: ContentRef }): string | undefined;
  /** The text of a form (a converted version's text, a description, a transcript). */
  text(form: FormRecord): Promise<string>;
  /** A converted form's version, parsed with its schema. */
  version(form: FormRecord): Promise<ConvertedVersion>;
}

/** Reading for people and LLMs: any form, a section, a window, rows of a table. */
export interface ResourceReader {
  read(args: ResourceReadArgs, who: Asking): Promise<ResourceReadResult>;
  /** The sections of the primary form, without their text, for choosing what to read on a small budget. */
  outline(uri: ResourceUri, who: Asking): Promise<Section[]>;
  /** A presigned download of the raw content or one form. */
  download(uri: ResourceUri, form: FormKind | undefined, who: Asking): Promise<{ url: string; mime: string; size: number }>;
}

/** What message content needs to know of the model chosen: its id (for logs) and what it takes. */
export type ContentModel = Pick<ModelInfo, 'id' | 'capabilities'>;

/**
 * A resource as message content for the model actually chosen: an image as an image part only for a vision model,
 * else an `<image>` block with its id that `hub/image_read` takes (`source` says where it came from); a pdf as a file
 * part only when the model takes files, else its text; audio the same with its transcript; text formats always as
 * text. One section is always its text in the primary form. Never fails: the worst case is one text part.
 */
export interface MessageContent {
  parts(uri: ResourceUri, model: ContentModel, who: Asking, options?: { section?: SectionKey; source?: string }): Promise<LlmContentPart[]>;
}

/** What `hub/image_read` answers with: the image it looked at, the vision model's answer and that model. */
export interface ImageAnswer {
  readonly image: { readonly id: ResourceUri; readonly name: string };
  readonly answer: string;
  readonly model: string;
}

/** Questions about images, for a model that can't see them (`hub/image_read`), answered by the `describe` role's model. */
export interface ImageQuestions {
  /**
   * Ask about an image, or a page of a pdf whose pages are pictures (`page`, from 1; the first few when absent).
   * Refused when it is neither, or no image model is set up. The model call is charged to `who.run`.
   */
  ask(uri: ResourceUri, question: string, who: Asking, signal?: AbortSignal, page?: number): Promise<ImageAnswer>;
}

/** Context made from resources, memory, and the context list as people browse it. */
/** Where a context source puts the items it makes: its group and owner, the source, and what new items start as. */
export interface ContextPlace {
  readonly group: ContextGroupId;
  readonly owner: ActorId;
  readonly source: ContextSourceId;
  readonly newStatus?: NewContextStatus | undefined;
}

export interface ContextLibrary {
  /**
   * Make context from a resource. `place` (a context source's import) puts the items in its group, owned by its owner,
   * with the source in their origin and its status for new items.
   */
  fromResource(args: ContextFromResourceArgs, who: Asking, place?: ContextPlace): Promise<ContextFromResourceResult>;
  remember(args: RememberArgs, who: Asking): Promise<RememberResult>;
  /** Edit a memory its author wrote: text, title and any context option (tied fns are its `decl.fns`). */
  update(args: UpdateMemoryArgs, who: Asking): Promise<{ name: QualifiedName; applied?: boolean | undefined; proposal?: ContextProposalId | undefined }>;
  /** Disable a memory (memory only; system context is turned off by its system or an admin). */
  forget(name: QualifiedName, who: Asking): Promise<ForgetResult>;
  list(query: ContextQuery, who: Asking): Promise<Page<ContextRecord>>;
  item(name: QualifiedName, who: Asking): Promise<ContextItemView>;
  /** A person's link from a context item (`linkContext`). */
  link(input: { from: QualifiedName; to: LinkTarget; relation: DeclarableRelation; weight: number }, who: Asking): Promise<ContextLink>;
  /** Remove a link a person drew (`unlinkContext`). */
  unlink(key: Pick<ContextLink, 'from' | 'toKey' | 'relation'>, who: Asking): Promise<boolean>;
  /**
   * A resource's sections changed: snapshot context made from them turns stale (live context reads the new text), and
   * context made from sections it no longer has (`removed`) waits for an admin to confirm its removal.
   */
  sectionsChanged(uri: ResourceUri, changed: readonly SectionKey[], removed?: readonly SectionKey[]): Promise<number>;
}

/** The resources module's services (`HubServices.resources`). */
export interface ResourceServices {
  readonly library: ResourceLibrary;
  /** What people's files are used in: who else sees them follows it (`uses.ts`). */
  readonly uses: FileUses;
  readonly forms: FormService;
  readonly reader: ResourceReader;
  readonly content: MessageContent;
  readonly context: ContextLibrary;
  /** Context as questions: metadata, splits, duplicates, statuses and Review (`questions/index.ts`). */
  readonly questions: ContextQuestions;
  /** Context owners and groups: the tree, edits, moves, owners, proposals and history (`context-owners/`). */
  readonly owners: ContextOwnership;
  /** The context sweep (`context-owners/sweep.ts`). */
  readonly sweep: ContextSweeper;
  /** Removing a group with everything in it (`context-owners/delete.ts`). */
  readonly groupDeletion: GroupDeletion;
  /** A group as a context folder: export and import (`context-owners/folder.ts`). */
  readonly folders: ContextFolders;
  /** The Context page's views: traces and the tester, usage, costs, activity, feedback, health, tests (`context-insight/`). */
  readonly insight: ContextInsight;
  /** Context sources: files imported as context into a group, decided file by file and kept in step (`sources/`). */
  readonly sources: ContextSources;
  /** Questions about images for models that can't see them. */
  readonly images: ImageQuestions;
}
