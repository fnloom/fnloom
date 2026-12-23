/**
 * The hub's sandbox page: one small, empty page the app frames to run HTML that may have scripts (a page a model
 * wrote). HTML given to a frame as `srcdoc` (or a `blob:` or `data:` URL) runs under the app's own content security
 * policy too, whose `script-src 'self'` stops every inline script, so such HTML needs a document that comes with a
 * policy of its own. The hub sends this one (`hub/src/api/sandbox-page.ts`) with `SANDBOX_PAGE_CSP` and a `sandbox`
 * that gives it an opaque origin however it is opened. It holds nothing until the app posts it one message, the HTML.
 */

/** Where the hub serves the sandbox page. */
export const SANDBOX_PAGE_PATH = '/sandbox/page';

/** What a sandboxed page may do besides show itself: run scripts, and nothing else (no same origin, forms, popups, top navigation, modals or downloads). */
export const SANDBOX_PAGE_SANDBOX = 'allow-scripts';

/**
 * What a sandboxed page may load: its own inline styles and scripts, pictures and media only as `data:` or `blob:` URLs,
 * fonts as `data:`, and no connections, frames, workers, form posts or base URL. `'unsafe-eval'` is left out: a page
 * that needs `eval` or `new Function` is rare, and leaving it out closes one more way to run text fetched or typed in.
 */
export const SANDBOX_PAGE_CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:', 'media-src data: blob:',
  "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'", "worker-src 'none'",
].join('; ');
