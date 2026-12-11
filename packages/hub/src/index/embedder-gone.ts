/**
 * The `embedder` system is gone (2026-12): it wrapped an EmbeddingGemma service fnloom never shipped, and the ollama
 * system serves the same model (its local-search setup pulls `embeddinggemma`). A hub whose search still names one of
 * its models (`embedder/document`, `embedder/query`, from the admin's Search meaning choice or the env pair) searches
 * by words alone. It isn't left like that silently: the admins get one inbox item (replaced in place, resolved once
 * nothing names it) leading to Admin › Models › Roles › Search meaning, where Ollama's `embeddinggemma` (Set up local
 * search) or a provider's embedding model is picked. Nothing is changed for them: the choice and its vectors stay
 * until an admin picks.
 */
import type { EmbedderChoice, ImageEmbedding } from '@fnloom/core';

/** The removed system's name: its models were `embedder/<model>`. */
export const GONE_SYSTEM = 'embedder';

/** The notice's key, so it is one item per admin, replaced in place. */
export const EMBEDDER_GONE_KEY = 'embedder-gone';

/** Where the notice leads: the Search meaning dialog on Admin › Models › Roles. */
export const EMBEDDER_GONE_LINK = { tab: 'roles', embedder: '1' } as const;

/** The embedders a hub's search names that came from the removed system, each once, in order. */
export function goneEmbedders(choice: EmbedderChoice, image?: ImageEmbedding): string[] {
  const named = [choice.document, choice.query, ...(image?.use === 'model' ? [image.embedder] : [])];
  return [...new Set(named.filter((name) => name.startsWith(`${GONE_SYSTEM}/`)))];
}

/** The notice for them: a title and a body that fits a notification. */
export function embedderGoneNotice(gone: readonly string[]): { title: string; body: string } {
  return {
    title: 'Search needs a new embedder',
    body: `${gone.join(', ')}: the embedder system is gone, so search is by words alone. Pick Ollama's embeddinggemma or a provider's model.`,
  };
}
