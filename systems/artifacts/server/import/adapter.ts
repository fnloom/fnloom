/** What a parser's adapter is given and gives: the seam that lets one format change parsers. */
import type { MergeFields, TableShape } from './docx-look.ts';
import type { FieldLink } from './docx-refs.ts';
import type { ImportLimits } from './limits.ts';
import type { PictureStore } from './pictures.ts';
import type { ReportBuilder } from './report.ts';
import type { ImportFormat, ImportTree } from './tree.ts';

/** What reading the file's own parts found, for what the parser doesn't say. */
export interface AdapterFacts {
  readonly tables?: readonly TableShape[];
  readonly mergeFields?: MergeFields;
  readonly commented?: ReadonlyMap<string, string>;
  /** The file's equations as LaTeX, in order. */
  readonly equations?: readonly string[];
  /** The fields that lead somewhere, by the words of their paragraph. */
  readonly fields?: ReadonlyMap<string, readonly FieldLink[]>;
  /** The named style each automatic one is based on. */
  readonly styles?: ReadonlyMap<string, string>;
}

export interface AdapterInput {
  readonly bytes: Uint8Array;
  readonly format: ImportFormat;
  readonly limits: ImportLimits;
  readonly facts: AdapterFacts;
  /** Where the adapter puts the file's pictures, and what it kept and dropped. */
  readonly pictures: PictureStore;
  readonly report: ReportBuilder;
  /** A PDF's pages to read (`1-20`); all when left out. */
  readonly pages?: string;
  /** A folder to keep the files the PDF reader loads in. */
  readonly cache?: string;
}

/** A tree without what is gathered around the adapter: the pictures and the report. */
export type AdaptedTree = Omit<ImportTree, 'format' | 'pictures' | 'report'>;

/** Reads files of some formats into a tree. */
export type ImportAdapter = (input: AdapterInput) => Promise<AdaptedTree>;
