/** What a parser's adapter is given and gives: the seam that lets one format change parsers. */
import type { TableLook } from '../../shared/deck-look.ts';
import type { ChartPart } from './charts.ts';
import type { MergeFields, TableShape } from './docx-look.ts';
import type { FieldLink } from './docx-refs.ts';
import type { ImportLimits } from './limits.ts';
import type { PictureStore } from './pictures.ts';
import type { ReportBuilder } from './report.ts';
import type { Align, ImportFormat, ImportTree, SlideKind, SlidePlace } from './tree.ts';

/** What a slide's markup says about one of its paragraphs. */
export interface LineFacts {
  readonly place?: SlidePlace;
  /** How deep it stands, from 0; absent when the parser reads lists itself. */
  readonly level?: number;
  /** What marks it; nothing for a plain paragraph. */
  readonly list?: 'bullet' | 'number';
  readonly start?: number;
}

/** What a slide's markup says that its text doesn't. */
export interface SlideFacts {
  readonly kind?: SlideKind;
  /** Its paragraphs by their words without spaces; the same words more than once in their order. */
  readonly lines: ReadonlyMap<string, readonly LineFacts[]>;
  /** Where its pictures stand that only their layout places, in points, in order. */
  readonly pictures?: ReadonlyArray<{ readonly x: number; readonly y: number; readonly width: number; readonly height: number }>;
  /** Its tables in order: how each cell's words line up, and the look its style is nearest to. */
  readonly tables?: ReadonlyArray<{ readonly aligns: ReadonlyArray<ReadonlyArray<Align | undefined>>; readonly look?: TableLook }>;
}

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
  /** A presentation's slides in order, and its charts by the names the parser gives them. */
  readonly slides?: readonly SlideFacts[];
  readonly charts?: ReadonlyMap<string, ChartPart>;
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
