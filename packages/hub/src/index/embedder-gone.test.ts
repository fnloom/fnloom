/**
 * A hub whose search still names the removed `embedder` system's models is found, whether its text pair or its
 * picture model names them, and the notice for it fits a notification and says what to pick.
 */
import { NOTIFICATION_BODY, QualifiedName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { embedderGoneNotice, goneEmbedders } from './embedder-gone.ts';

const q = (name: string) => QualifiedName.parse(name);

describe('the removed embedder system', () => {
  it('is found in the text pair and the picture model, each name once', () => {
    expect(goneEmbedders({ document: q('embedder/document'), query: q('embedder/query') })).toEqual(['embedder/document', 'embedder/query']);
    expect(goneEmbedders({ document: q('embedder/document'), query: q('embedder/document') }, { use: 'text' })).toEqual(['embedder/document']);
    expect(goneEmbedders({ document: q('ollama/embeddinggemma:latest'), query: q('ollama/embeddinggemma:latest') }, { use: 'model', embedder: q('embedder/pics') })).toEqual(['embedder/pics']);
    // another system's models, even one whose name starts the same, are not it
    expect(goneEmbedders({ document: q('ollama/embeddinggemma:latest'), query: q('embedders/query') })).toEqual([]);
  });

  it('says what to pick, within a notification\'s length', () => {
    const { title, body } = embedderGoneNotice(['embedder/document', 'embedder/query']);
    expect(title).toBe('Search needs a new embedder');
    expect(body).toContain('embeddinggemma');
    expect(body.length).toBeLessThanOrEqual(NOTIFICATION_BODY);
  });
});
