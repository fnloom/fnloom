/** The one rule for whether a document and a query embedder can be the index's pair. */
import { describe, expect, it } from 'vitest';
import { EmbedderChoice, embedderPairProblem, type EmbedderCandidate } from './embedders.ts';

const gemma: EmbedderCandidate = { embedder: 'ollama/embeddinggemma:latest', dimensions: 768, text: true };
const doc: EmbedderCandidate = { embedder: 'vectors/document', dimensions: 768, text: true, space: 'gemma-300m' };
const query: EmbedderCandidate = { embedder: 'vectors/query', dimensions: 768, text: true, space: 'gemma-300m' };
const pair = (document: string, q: string) => EmbedderChoice.parse({ document, query: q });

describe('embedderPairProblem', () => {
  it('takes one model for both, or two that declare one space', () => {
    expect(embedderPairProblem(pair(gemma.embedder, gemma.embedder), [gemma])).toBeUndefined();
    expect(embedderPairProblem(pair(doc.embedder, query.embedder), [doc, query])).toBeUndefined();
  });

  it('says why a pair can\'t be used', () => {
    expect(embedderPairProblem(pair('x/gone', gemma.embedder), [gemma])).toBe('x/gone is not connected.');
    expect(embedderPairProblem(pair(gemma.embedder, 'x/gone'), [gemma])).toBe('x/gone is not connected.');
    expect(embedderPairProblem(pair('p/pics', 'p/pics'), [{ embedder: 'p/pics', dimensions: 4, text: false }])).toBe('p/pics doesn\'t embed text.');
    expect(embedderPairProblem(pair('p/x', 'p/x'), [{ embedder: 'p/x', dimensions: 4, text: true, unavailable: 'Not yet.' }])).toBe('p/x: Not yet.');
    expect(embedderPairProblem(pair(doc.embedder, 'p/small'), [doc, { embedder: 'p/small', dimensions: 384, text: true }])).toBe('vectors/document gives 768 numbers and p/small 384: they aren\'t one space.');
    expect(embedderPairProblem(pair(doc.embedder, gemma.embedder), [doc, gemma])).toContain('don\'t declare the same vector space');
  });
});
