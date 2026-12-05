/**
 * The page a page load gets from the front door while fnloom updates and no hub can answer yet (`front-door.ts`): it
 * says so and tries again by itself. Self-contained (inline style and script, no requests of its own), since nothing
 * else can be served at that moment.
 */

/** Text safe to put in HTML. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

/** The updating page for a version being started (empty: fnloom is starting). */
export function updatingPage(version: string): string {
  const what = version === '' ? 'fnloom is starting' : `fnloom is updating to ${escapeHtml(version)}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Updating fnloom</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:Canvas;color:CanvasText}main{max-width:28rem;padding:1.5rem;text-align:center}p{opacity:.75}</style>
</head><body><main><h1>${what}</h1><p>This page comes back by itself in a few seconds. Nothing you were doing is lost.</p></main>
<script>setTimeout(function(){location.reload()},5000)</script></body></html>`;
}
