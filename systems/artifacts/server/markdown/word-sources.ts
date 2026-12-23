/**
 * A document's sources as Word keeps them, so they stand in its Source Manager for whoever cites on in Word. The
 * citations themselves are words linked to our own list, not Word's citation fields: Word would write those anew in
 * its own style, and the Word file would then say something else than the PDF.
 */
import type { DocumentBibliography } from 'docx';
import { CitationStyle as WordStyle, createBibliography, SourceType, type Source as WordSource } from 'docx/bibliography';
import type { CitationStyle, Source } from '../../shared/sources.ts';

/** The kind of source Word files it under, by the fields it has. */
function typeOf({ in: container, volume, issue, publisher, url }: Source): WordSource['type'] {
  if (container !== undefined) { return publisher !== undefined && volume === undefined && issue === undefined ? SourceType.BOOK_SECTION : SourceType.JOURNAL_ARTICLE; }
  return publisher !== undefined ? SourceType.BOOK : url !== undefined ? SourceType.WEBSITE : SourceType.MISCELLANEOUS;
}

function wordSource(source: Source): WordSource {
  const { key, authors, title, year, in: container, volume, issue, pages, publisher, url, doi, note } = source;
  const type = typeOf(source);
  const [first] = authors;
  // Word takes one organisation, or people
  const corporate = authors.length === 1 && first !== undefined && 'name' in first ? first.name : undefined;
  const address = url ?? (doi === undefined ? undefined : `https://doi.org/${doi.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '')}`);
  return {
    tag: key, type,
    ...(corporate !== undefined ? { corporateAuthor: corporate } : authors.length === 0 ? {} : { authors: authors.map((author) => ('name' in author ? { lastName: author.name } : { lastName: author.family, firstName: author.given })) }),
    ...(title === undefined ? {} : { title }), ...(year === undefined ? {} : { year }), ...(container === undefined ? {} : type === SourceType.BOOK_SECTION ? { bookTitle: container } : { journalName: container }),
    ...(volume === undefined ? {} : { volume }), ...(issue === undefined ? {} : { issue }), ...(pages === undefined ? {} : { pages }), ...(publisher === undefined ? {} : { publisher }),
    ...(address === undefined ? {} : { url: address }), ...(note === undefined ? {} : { comments: note }),
  };
}

/** The sources, for the Word file's own list; undefined when there are none. */
export function wordSources(sources: readonly Source[], style: CitationStyle | undefined): DocumentBibliography | undefined {
  return sources.length === 0 ? undefined : createBibliography({ style: style === 'numeric' ? WordStyle.IEEE : WordStyle.APA, sources: sources.map(wordSource) });
}
