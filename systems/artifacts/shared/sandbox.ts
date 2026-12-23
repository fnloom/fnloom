/**
 * How a page artifact (model-written HTML that may run scripts) is shown: in a sandboxed frame whose origin is opaque
 * (`allow-scripts` without `allow-same-origin`), so its scripts can't read the app's storage, cookies or DOM, can't
 * navigate the app, open windows, submit forms or download; and under a Content Security Policy that allows nothing
 * from the network, so it can't send what it sees anywhere. In the app the frame is the hub's sandbox page, whose
 * response carries both (`@fnloom/core`'s `sandbox-page.ts`); the policy also goes into the page itself as the first
 * element of its head, before anything the page says, so nothing in the page can loosen it (a later policy can only
 * narrow it), and the picture the headless browser draws of the page is held to it too.
 */
import { SANDBOX_PAGE_CSP, SANDBOX_PAGE_SANDBOX } from '@fnloom/core';

/** The frame's sandbox: scripts may run, nothing else. */
export const PAGE_SANDBOX = SANDBOX_PAGE_SANDBOX;

/** The page's policy: inline styles and scripts, `data:` and `blob:` pictures and media, and no network. */
export const PAGE_CSP = SANDBOX_PAGE_CSP;

/** The policy as a meta element. */
export const PAGE_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`;

/** The end of a leading doctype (and any comments or space before it), or 0. */
function afterDoctype(html: string): number {
  const match = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html);
  return match === null ? 0 : match[0].length;
}

/**
 * The page with the policy as the first element of its head: inside `<head>` when it has one, else a head made right
 * after `<html>`, else a head put after the doctype (an HTML parser opens html and head around it). Nothing before it
 * can be author markup but the doctype and `<html>` itself.
 */
export function sandboxedSrcdoc(html: string): string {
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  // a <head> written after body content isn't the head: only trust one before any other element but <html>
  if (head !== null) {
    const before = html.slice(afterDoctype(html), head.index).replace(/<!--[\s\S]*?-->/g, '').replace(/<html(?:\s[^>]*)?>/i, '');
    if (before.trim() === '') {
      const at = head.index + head[0].length;
      return `${html.slice(0, at)}${PAGE_CSP_META}${html.slice(at)}`;
    }
  }
  const root = /<html(?:\s[^>]*)?>/i.exec(html);
  if (root !== null && html.slice(afterDoctype(html), root.index).replace(/<!--[\s\S]*?-->/g, '').trim() === '') {
    const at = root.index + root[0].length;
    return `${html.slice(0, at)}<head>${PAGE_CSP_META}</head>${html.slice(at)}`;
  }
  const at = afterDoctype(html);
  return `${html.slice(0, at)}<head>${PAGE_CSP_META}</head>${html.slice(at)}`;
}
