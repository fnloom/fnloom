/**
 * The page a page load gets while fnloom updates and no hub can answer yet (the front door past its 30-second hold, or
 * the placeholder on the port during a short stop): it says so and tries again by itself, reloading once a hub answers.
 * Self-contained (inline style and script, no requests of its own but the check of the page itself).
 */

/** The header an "updating" answer carries: the version being installed. */
export const UPDATING_HEADER = 'x-fnloom-updating';

/** HTML-escape a little text. */
function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

/** The page a browser loading fnloom gets while it updates: plain, light and dark, and trying again by itself. */
export function updatingPage(version: string, seconds = 40): string {
  const what = version === '' ? 'fnloom is updating' : `fnloom is updating to ${escape(version)}`;
  const about = Math.max(5, Math.round(seconds));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Updating fnloom</title>
<style>
:root { color-scheme: light dark; --bg: #f7f7f5; --fg: #1d1d1b; --muted: #6b6b66; }
@media (prefers-color-scheme: dark) { :root { --bg: #161615; --fg: #ededea; --muted: #a3a39e; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { padding: 24px; max-width: 28rem; text-align: center; }
h1 { font-size: 1.25rem; margin: 0 0 8px; }
p { margin: 0; color: var(--muted); }
</style></head>
<body><main><h1>${what}</h1><p>It will be back in about ${String(about)} seconds. This page reloads by itself.</p></main>
<script>
(function () {
  var wait = 3000;
  function again() {
    fetch(location.href, { cache: 'no-store' }).then(function (r) {
      if (!r.headers.get('${UPDATING_HEADER}') && r.status < 500) { location.reload(); return; }
      setTimeout(again, wait);
    }, function () { setTimeout(again, wait); });
  }
  setTimeout(again, wait);
})();
</script></body></html>
`;
}
