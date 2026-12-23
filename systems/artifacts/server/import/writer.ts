/**
 * What turns an import tree into one of our formats: one writer for documents (fnloom Markdown) and one for decks. A
 * writer is a pure function of the tree; the caller has kept the pictures as hub resources first and says where each
 * one is, then checks and saves the source the writer gives.
 */
import type { ArtifactKind } from '../../shared/types.ts';
import type { CommentsMode, ImportReport } from './report.ts';
import type { ChartBlock, ImportContent, ImportTree } from './tree.ts';

/** What a writer is told beside the tree. */
export interface WriteOptions {
  /** The resource uri a picture was kept at, by `Picture.id`; undefined when it couldn't be kept (its place says so). */
  readonly pictureUri: (id: string) => string | undefined;
  /** Whether comments become `> [!note]` callouts, report lines (see `reportComments`) or nothing. */
  readonly comments: CommentsMode;
  /** Where the numbers of a deck's chart are, in a sheet artifact; undefined when they are in none, and it is written as a table. */
  readonly chartRange?: (chart: ChartBlock, title: string) => { readonly sheet: string; readonly range: string } | undefined;
}

/** What a file said of its slots. */
export interface ImportedSlots {
  /** Slots that stand for a picture. */
  readonly pictures: readonly string[];
  /** The names Word had for them, where a slot couldn't have the same: what the form asks with. */
  readonly names: Readonly<Record<string, string>>;
}

/** What a writer gives: the artifact's source, and the tree's report with what this format couldn't say added. */
export interface WrittenImport {
  readonly source: string;
  /** The title the file itself shows. */
  readonly title?: string;
  /** What is known of the slots taken from a file made a template (`slots.ts`), beside what their names say. */
  readonly slots?: ImportedSlots;
  readonly report: ImportReport;
}

/** A tree whose content is of one kind. */
export type TreeOf<Kind extends ImportContent['kind']> = ImportTree & { readonly content: Extract<ImportContent, { kind: Kind }> };

/** A writer, by the artifact it makes and the content it takes. */
export interface TreeWriter<Kind extends ImportContent['kind']> {
  readonly makes: Extract<ArtifactKind, Kind>;
  write(tree: TreeOf<Kind>, options: WriteOptions): WrittenImport;
}

export type DocumentWriter = TreeWriter<'document'>;
export type DeckWriter = TreeWriter<'deck'>;
