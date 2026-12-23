/**
 * A web page's own text: its markup without what is around the text on a site (menus, sidebars, forms, scripts,
 * cookie notes, what is hidden) and only its main part when it marks one that holds most of its words. Pages saved as
 * files become documents from what is left.
 */
import render from 'dom-serializer';
import type { Element, ParentNode } from 'domhandler';
import { getElementsByTagName, hasChildren, isTag, removeElement, textContent } from 'domutils';
import { Parser, parseDocument } from 'htmlparser2';
import { ImportRefused } from './limits.ts';

/** Elements that are never a page's text. */
const NEVER: ReadonlySet<string> = new Set([
  'script', 'style', 'noscript', 'template', 'nav', 'aside', 'form', 'button', 'input', 'select', 'textarea', 'iframe', 'object', 'embed', 'canvas', 'dialog', 'svg', 'audio', 'video', 'menu', 'link', 'meta', 'base',
]);
const ROLES: ReadonlySet<string> = new Set(['navigation', 'banner', 'contentinfo', 'search', 'complementary', 'dialog', 'alertdialog', 'menu', 'menubar', 'toolbar']);

/** Whether an element is around the text, not of it. A header or footer is of the text inside an article, a section or the main part. */
function around(element: Element): boolean {
  const { name, attribs } = element;
  if (NEVER.has(name) || ROLES.has(attribs['role'] ?? '') || attribs['aria-hidden'] === 'true' || 'hidden' in attribs) { return true; }
  if (/(?:^|;)\s*display\s*:\s*none/i.test(attribs['style'] ?? '')) { return true; }
  if (name !== 'header' && name !== 'footer') { return false; }
  for (let up = element.parent; up !== null; up = up.parent) { if (isTag(up) && ['article', 'main', 'section'].includes(up.name)) { return false; } }
  return true;
}

/** Take out what is around the text, without recursion (a hostile page may nest without end). */
function strip(root: ParentNode): void {
  const stack: ParentNode[] = [root];
  for (let parent = stack.pop(); parent !== undefined; parent = stack.pop()) {
    for (const child of [...parent.children]) {
      if (isTag(child) && around(child)) { removeElement(child); } else if (hasChildren(child)) { stack.push(child); }
    }
  }
}

const words = (node: ParentNode) => textContent(node).replace(/\s+/g, ' ').trim().length;

/** A page's bytes as text, in the encoding they say they are in (UTF-8 when they don't). */
export function pageText(bytes: Uint8Array): string {
  const said = /<meta[^>]{0,200}charset\s*=\s*["']?\s*([\w-]+)/i.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 2_048)))?.[1];
  const marked = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  try { return new TextDecoder(marked ?? said ?? 'utf-8').decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

/** The deepest elements may nest: past any real page, and few enough to walk. */
const MAX_DEPTH = 1_000;

/** Refuse a page with more elements, or deeper ones, than may be read: building it takes time that grows with both. */
function checkMarkup(html: string, elements: number): void {
  let count = 0;
  let depth = 0;
  const parser = new Parser({
    onopentag() { count += 1; depth += 1; if (count > elements || depth > MAX_DEPTH) { throw new ImportRefused('too-big', 'This page holds too much markup, so it was not read.'); } },
    onclosetag() { depth -= 1; },
  });
  parser.write(html);
  parser.end();
}

/** A page's text as markup, with its title in the head as the page has it. */
export function readableHtml(html: string, elements = Number.POSITIVE_INFINITY): string {
  checkMarkup(html, elements);
  const doc = parseDocument(html);
  const title = getElementsByTagName('title', doc, true, 1)[0];
  const lang = getElementsByTagName('html', doc, true, 1)[0]?.attribs['lang'];
  const name = title === undefined ? '' : textContent(title).trim();
  strip(doc);
  const body = getElementsByTagName('body', doc, true, 1)[0] ?? doc;
  const all = words(body);
  // the largest article or main part, when it is most of what the page says
  const main = [...getElementsByTagName('main', body, true), ...getElementsByTagName('article', body, true)].map((element) => ({ element, size: words(element) })).sort((a, b) => b.size - a.size)[0];
  const text = main !== undefined && main.size * 2 > all ? main.element : body;
  const head = `<title>${name.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</title>`;
  return `<!doctype html><html${lang === undefined ? '' : ` lang="${lang.replace(/[^\w-]/g, '')}"`}><head><meta charset="utf-8">${head}</head><body>${render(text.children)}</body></html>`;
}
