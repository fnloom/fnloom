/**
 * The sources a document cites, kept in its own front matter (`references`), and the styles it may cite them in. Two
 * styles, both written by us in the same words for every format: author-date, as reports and the social sciences do
 * (Smith, 2004), and numeric, as engineering and the sciences do [1].
 */

export const CITATION_STYLES = ['author-date', 'numeric'] as const;
export type CitationStyle = (typeof CITATION_STYLES)[number];

/** An author: a person's family and given names, or an organisation as it is written. */
export type Author = { readonly family: string; readonly given: string } | { readonly name: string };

/** One source. */
export interface Source {
  /** What the text cites it by. */
  readonly key: string;
  readonly authors: readonly Author[];
  readonly title?: string;
  readonly year?: string;
  /** What it is part of: a journal, a book, a site. */
  readonly in?: string;
  readonly volume?: string;
  readonly issue?: string;
  readonly pages?: string;
  readonly publisher?: string;
  readonly url?: string;
  readonly doi?: string;
  readonly note?: string;
  /** Fields it was given that nothing reads. */
  readonly unknown: readonly string[];
}

/** The fields a source takes, in the order they are taught. */
export const SOURCE_FIELDS = ['author', 'title', 'year', 'in', 'volume', 'issue', 'pages', 'publisher', 'url', 'doi', 'note'] as const;
