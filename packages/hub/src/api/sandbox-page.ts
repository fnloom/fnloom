/**
 * The sandbox page (`SANDBOX_PAGE_PATH`): the empty document the app frames to run HTML with scripts, such as a page a
 * model wrote. The app's own policy (`appCsp`) allows no inline script and a `srcdoc` frame is held to it, so the HTML
 * runs in this document instead, under this response's policy: inline scripts, no network, and a `sandbox` that gives
 * it an opaque origin even when it is opened by itself. The policy stays on the document after the HTML is written.
 *
 * It takes one message, from the window that frames it and only when that is the app (the same address), and writes it
 * over itself; it never sends one. It is the same for everybody and holds nobody's data, so it needs no sign-in.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SANDBOX_PAGE_CSP, SANDBOX_PAGE_PATH, SANDBOX_PAGE_SANDBOX } from '@fnloom/core';
import type { FileRoute } from './serve.ts';

/** Its headers, over the ones every response carries: only the app may frame it, and its policy holds however it is opened. */
export const SANDBOX_PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': `${SANDBOX_PAGE_CSP}; sandbox ${SANDBOX_PAGE_SANDBOX}; frame-ancestors 'self'`,
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'no-referrer',
  'content-type': 'text/html; charset=utf-8',
  // the same bytes for everybody, but always asked for, so an updated hub's page is the one used
  'cache-control': 'no-cache',
};

/** The document: a script that waits for the one message and writes it. */
export const SANDBOX_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Page</title>
<script>
addEventListener('message', function take(event) {
  if (parent === window || event.source !== parent || event.origin !== location.origin || typeof event.data !== 'string') return;
  removeEventListener('message', take);
  document.open();
  document.write(event.data);
  document.close();
});
</script>
</head>
<body></body>
</html>
`;

/** Serves the sandbox page. */
export class SandboxPageRoute implements FileRoute {
  serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || path !== SANDBOX_PAGE_PATH) { return Promise.resolve(false); }
    res.writeHead(200, { ...SANDBOX_PAGE_HEADERS, 'content-length': Buffer.byteLength(SANDBOX_PAGE_HTML) });
    res.end(req.method === 'HEAD' ? undefined : SANDBOX_PAGE_HTML);
    return Promise.resolve(true);
  }
}
