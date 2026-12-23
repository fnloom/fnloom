/**
 * What stands in a document's View that the app draws itself, by the `data-live` its place has in the HTML the hub
 * writes: a `diagram` (Mermaid) and a `widget`, live and at their own height; a `picture` the hub holds, at the size
 * the document gives it; a picture from `outside`, asked about before it loads; and `code`, which can be copied.
 */
export const LIVE_PARTS = ['diagram', 'widget', 'picture', 'outside', 'code'] as const;
export type LivePart = (typeof LIVE_PARTS)[number];
