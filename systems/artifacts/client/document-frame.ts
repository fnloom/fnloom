/**
 * The frame a document is shown in, apart from its component: what may happen in it, how the hub's HTML is put in it,
 * the parts the app draws over it, and where a link in it goes.
 *
 * The frame runs nothing: it is sandboxed without scripts, under a policy that names no script source and lets
 * nothing be fetched (pictures and fonts only as data), so whatever a document holds can't run, load or send anything.
 * It keeps the app's origin, which is safe only because no script can run in it, so the app itself can measure it, put
 * the live parts over it and handle its links; the document gets no say in any of that.
 */
import { RESOURCE_LINK } from '@fnloom/sdk';
import type { InjectionKey } from 'vue';
import { LIVE_PARTS, type LivePart } from '../shared/live.ts';

/** Never `allow-scripts` here: with the app's origin it would let a document act as the app. */
export const DOCUMENT_SANDBOX = 'allow-same-origin';

/** The frame's policy: its own inline styles, pictures and fonts as data, and nothing else. */
export const DOCUMENT_CSP = 'default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; form-action \'none\'; base-uri \'none\'';

/** The empty page the frame opens with, so the policy holds before any of the document is in it. */
export const DOCUMENT_SHELL = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DOCUMENT_CSP}"></head><body></body></html>`;

/** A document as the hub wrote it for the app: its page, and the style rules of the fonts it is set in. */
export interface WrittenDocument {
  readonly html: string;
  readonly fonts: readonly string[];
}

/** Writes a document's source as the hub does; where the page or the card provides it, documents show as their exports look. */
export type DocumentReader = (source: string) => Promise<WrittenDocument>;
export const DOCUMENT_READER: InjectionKey<DocumentReader> = Symbol('artifacts.documentReader');

/** A place in the document that the app draws. */
export interface DocumentPart {
  /** The same for the same thing in the next version, so a live widget stays as it is while text around it changes. */
  readonly key: string;
  readonly kind: LivePart;
  /** The fence's text, the code, or the picture's address. */
  readonly source: string;
  readonly alt: string;
  readonly place: HTMLElement;
}

/** What the hub's HTML never holds; dropped all the same. */
const UNWANTED = 'script, iframe, frame, object, embed, base, meta, link, form, template';

/** Set one of the frame's style elements, by what it holds. */
function setStyle(doc: Document, part: 'document' | 'fonts', css: string): void {
  let style = doc.head.querySelector<HTMLStyleElement>(`style[data-part="${part}"]`);
  if (style === null) {
    style = doc.createElement('style');
    style.dataset['part'] = part;
    doc.head.append(style);
  }
  if (style.textContent !== css) { style.textContent = css; }
}

/** Put a written document in the frame's page, in place of the one there, and give the places the app draws. */
export function putDocument(doc: Document, written: WrittenDocument): DocumentPart[] {
  const page = new DOMParser().parseFromString(written.html, 'text/html');
  for (const node of page.querySelectorAll(UNWANTED)) { node.remove(); }
  for (const node of page.body.querySelectorAll('*')) {
    for (const name of node.getAttributeNames()) { if (/^on/i.test(name)) { node.removeAttribute(name); } }
  }
  setStyle(doc, 'fonts', written.fonts.join('\n'));
  setStyle(doc, 'document', [...page.head.querySelectorAll('style')].map((style) => style.textContent).join('\n'));
  doc.documentElement.lang = page.documentElement.lang;
  doc.body.replaceChildren(...[...page.body.childNodes].map((node) => doc.importNode(node, true)));
  const seen = new Map<string, number>();
  return [...doc.body.querySelectorAll<HTMLElement>('[data-live]')].flatMap((place) => {
    const kind = LIVE_PARTS.find((one) => one === place.dataset['live']);
    if (kind === undefined) { return []; }
    const source = kind === 'code' ? place.textContent : place.dataset['source'] ?? '';
    const name = `${kind}:${source}`;
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return [{ key: `${String(count)}:${name}`, kind, source, alt: place.dataset['alt'] ?? '', place }];
  });
}

/** An empty picture of a size, which holds a picture's place in the document while the app draws it there. */
export function blankPicture(width: number, height: number): string {
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}"/>`)}`;
}

/** A fence of the app's Markdown around some text, longer than any inside it. */
export function fenced(lang: string, text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

/** Where a link in a document goes: a place in it, a page of the app, or somewhere else in a tab of its own. */
export type LinkTarget = { readonly to: 'place'; readonly id: string } | { readonly to: 'app'; readonly path: string } | { readonly to: 'outside'; readonly url: string };

/** Read a link's address; undefined for one that goes nowhere from here (a script, a file, a page beside this one). */
export function linkTarget(href: string): LinkTarget | undefined {
  const link = href.trim();
  if (link.startsWith('#')) {
    try { return { to: 'place', id: decodeURIComponent(link.slice(1)) }; } catch { return { to: 'place', id: link.slice(1) }; }
  }
  if (/^\/(?![/\\])/.test(link)) { return { to: 'app', path: link }; }
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(link)) { return { to: 'outside', url: link }; }
  return RESOURCE_LINK.test(link) ? { to: 'app', path: `/resources?uri=${encodeURIComponent(link)}` } : undefined;
}

/** Copy text; whether it worked. Plain http pages have no Clipboard API, so a hidden text box does it there. */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // not allowed: the text box needs no permission
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to copy outside a secure context (plain http on the LAN)
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
