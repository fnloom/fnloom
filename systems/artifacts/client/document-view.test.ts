/**
 * A document in its frame: what the frame may do (nothing runs, nothing loads), the hub's HTML put in it without what it
 * should never hold, the parts the app draws over their places, where links go, what shows before the page is there and
 * when it won't come, and its pages. What only a browser can tell (heights, places, the policy at work) is checked by
 * `npm run preview:documents`.
 */
import { ResourceUri } from '@fnloom/core';
import { APP_COMPONENTS, CHAT_HOST, RESULT_VIEW, type ChatHost, type SharedComponents } from '@fnloom/sdk';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { toLiveHtml } from '../server/markdown/html.ts';
import { parseDoc } from '../server/markdown/parse.ts';
import ArtifactPreview from './ArtifactPreview.vue';
import { DOCUMENT_CSP, DOCUMENT_READER, DOCUMENT_SHELL, fenced, linkTarget, putDocument, type DocumentReader } from './document-frame.ts';
import DocumentPages from './DocumentPages.vue';
import DocumentView from './DocumentView.vue';
import { documentReader, type RenderedPage } from './library.ts';

enableAutoUnmount(afterEach);
// the test DOM's observer never tells: without one, everything counts as on the screen
beforeEach(() => { vi.stubGlobal('IntersectionObserver', undefined); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

/** What the hub writes for a source. */
const written = (source: string) => {
  const doc = parseDoc(source);
  const { html, fonts } = toLiveHtml(doc.tree, doc.front, 'T');
  return { html, fonts: fonts.map((font) => font.css) };
};
const reader: DocumentReader = (source) => Promise.resolve(written(source));

const Markdown = defineComponent((props: { source: string }) => () => h('div', { class: 'md' }, props.source), { props: ['source'] });
const Image = defineComponent((props: { src: string; alt: string }) => () => h('img', { class: 'app-picture', 'data-src': props.src, alt: props.alt }), { props: ['src', 'alt'] });
const Button = defineComponent((_props, { slots }) => () => h('button', slots['default']?.()));
const Result = defineComponent((props: { title: string; value?: unknown; viewKey?: string }) => () => h('div', { class: 'result' }, props.title), { props: ['title', 'value', 'viewKey'] });
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the parts a document draws
const components = { Markdown, Image, Button } as unknown as SharedComponents;

function show(source: string, options: { read?: DocumentReader; chat?: ChatHost; widget?: () => Promise<{ result: null; title: string }> } = {}) {
  return mount(DocumentView, {
    props: { source, read: options.read ?? reader, widget: options.widget }, slots: { default: ({ failed }: { failed: boolean }) => h('p', { class: 'first' }, failed ? 'won\'t come' : 'text first') },
    global: { provide: { [APP_COMPONENTS]: components, [RESULT_VIEW]: Result, ...(options.chat === undefined ? {} : { [CHAT_HOST]: options.chat }) } },
  });
}
/** The frame's page, as the browser would have it once the empty page has loaded. */
async function load(wrapper: ReturnType<typeof show>): Promise<Document> {
  await flushPromises();
  const frame = wrapper.get<HTMLIFrameElement>('[data-testid=document-frame]');
  const page = document.implementation.createHTMLDocument('');
  Object.defineProperty(frame.element, 'contentDocument', { value: page, configurable: true });
  await frame.trigger('load');
  await flushPromises();
  return page;
}

describe('the frame', () => {
  it('runs no scripts, sends nothing and loads nothing', async () => {
    const wrapper = show('# One');
    await flushPromises();
    const frame = wrapper.get('[data-testid=document-frame]');
    // the app's origin is only safe while no script can run in it
    expect(frame.attributes('sandbox')).toBe('allow-same-origin');
    expect(frame.attributes()).toMatchObject({ csp: DOCUMENT_CSP, allow: '', referrerpolicy: 'no-referrer', srcdoc: DOCUMENT_SHELL });
    expect(DOCUMENT_CSP).toContain('default-src \'none\'');
    expect(DOCUMENT_CSP).not.toMatch(/script-src|connect-src|https?:|\*/);
    expect(DOCUMENT_SHELL.indexOf('Content-Security-Policy')).toBeLessThan(DOCUMENT_SHELL.indexOf('</head>'));
  });

  it('never holds a script, a frame or an event handler, whatever it is given', () => {
    const page = document.implementation.createHTMLDocument('');
    putDocument(page, {
      html: '<html lang="fr"><head><style>p { color: red }</style><base href="https://bad.test"></head><body><p onclick="x()">Text<script>x()</script></p><iframe src="/x"></iframe><svg onload="x()"><script>x()</script></svg><form action="/x"></form></body></html>', fonts: ['@font-face { }'],
    });
    expect(page.body.innerHTML).toBe('<p>Text</p><svg></svg>');
    expect(page.head.querySelector('base')).toBeNull();
    expect([...page.head.querySelectorAll('style')].map((style) => style.textContent)).toEqual(['@font-face { }', 'p { color: red }']);
    expect(page.documentElement.lang).toBe('fr');
  });

  it('holds a hostile document as text', () => {
    const page = document.implementation.createHTMLDocument('');
    const parts = putDocument(page, written([
      '---', 'title: "<img src=x onerror=hit()>"', 'accent: "#b91c1c"', 'header: "</style><script>hit()</script>"', '---', '', '# <script>hit()</script> H', '', '<style>@import url(https://bad.test)</style>', '',
      '[a](javascript:hit()) [b](data:text/html,x)', '', '![x" onload="hit()](hub://a.png){width="50%;background:url(https://bad.test)"}', '', ':span[t]{color="red;background:url(https://bad.test)"}', '', '```widget', '{"widget": "</div><script>hit()</script>"}', '```',
    ].join('\n')));
    expect(page.querySelectorAll('script, iframe, [onload], [onerror]')).toHaveLength(0);
    // where it asked for something it is a word in the text, or a link; never a style or an address
    expect([...page.querySelectorAll('style')].map((style) => style.textContent).join('')).not.toMatch(/bad\.test|@import|<script/);
    expect([...page.querySelectorAll('[style], [src]')].map((node) => `${node.getAttribute('style') ?? ''} ${node.getAttribute('src') ?? ''}`).join('')).not.toContain('bad.test');
    expect([...page.querySelectorAll('a[href]')].map((link) => link.getAttribute('href'))).not.toContain('javascript:hit()');
    expect(page.querySelector('h1')?.textContent).toBe('<img src=x onerror=hit()>');
    expect(parts.find((part) => part.kind === 'picture')).toMatchObject({ source: 'hub://a.png', alt: 'x" onload="hit()' });
  });
});

describe('links', () => {
  it('go to a place in the document, a page of the app, or a tab of their own; others nowhere', () => {
    expect(linkTarget('#results')).toEqual({ to: 'place', id: 'results' });
    expect(linkTarget('#caf%C3%A9')).toEqual({ to: 'place', id: 'café' });
    expect(linkTarget('#100%')).toEqual({ to: 'place', id: '100%' });
    expect(linkTarget('/s/artifacts/library')).toEqual({ to: 'app', path: '/s/artifacts/library' });
    expect(linkTarget('hub://resources/a.pdf')).toEqual({ to: 'app', path: '/resources?uri=hub%3A%2F%2Fresources%2Fa.pdf' });
    expect(linkTarget(' https://example.com/a ')).toEqual({ to: 'outside', url: 'https://example.com/a' });
    expect(linkTarget('mailto:a@example.com')).toEqual({ to: 'outside', url: 'mailto:a@example.com' });
    for (const link of ['javascript:x()', ' JavaScript:x()', 'data:text/html,x', 'vbscript:x', 'blob:x', '//bad.test', '/\\bad.test', 'other.html']) { expect(linkTarget(link)).toBeUndefined(); }
  });

  it('are handled by the app: a tab with no way back, the app\'s own pages, and a heading', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const paths: string[] = [];
    const chat: ChatHost = { ask: () => Promise.resolve(true), settled: () => Promise.resolve({ ok: true, output: null }), navigate: (path) => { paths.push(path); }, attach: () => Promise.resolve(true) };
    const page = await load(show('# One {#one}\n\n[out](https://example.com) [in](/s/x/y) [down](#one) [bad](javascript:x)', { chat }));
    const heading = page.getElementById('one');
    if (heading === null) { throw new Error('no heading'); }
    const scrolled = vi.fn();
    heading.scrollIntoView = scrolled;
    const click = (index: number, how: MouseEventInit = {}) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...how });
      page.querySelectorAll('a')[index]?.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect([click(0), click(1), click(1, { ctrlKey: true }), click(2), click(3)]).toEqual([true, true, true, true, true]);
    expect(opened.mock.calls).toEqual([['https://example.com', '_blank', 'noopener,noreferrer'], ['/s/x/y', '_blank', 'noopener,noreferrer']]);
    expect(paths).toEqual(['/s/x/y']);
    expect(scrolled).toHaveBeenCalledOnce();
  });
});

describe('what the app draws in it', () => {
  it('draws widgets live, diagrams, pictures and code\'s Copy over their places, and names a fence it can\'t read', async () => {
    const widget = vi.fn(() => Promise.resolve({ result: null, title: 'Sales' }));
    const wrapper = show('```mermaid\nflowchart LR\n```\n\n```widget\n{"widget": "widgets/sales"}\n```\n\n![Hills](hub://resources/hills.png){width=50%}\n\n![Web](https://example.com/x.png)\n\n```js\n1 + 1\n```\n\n```widget\nnope\n```\n', { widget });
    const page = await load(wrapper);
    expect(wrapper.findAll('[data-part]').map((part) => part.attributes('data-part'))).toEqual(['diagram', 'widget', 'picture', 'outside', 'code']);
    expect(wrapper.get('[data-part=diagram] .md').text()).toBe('```mermaid\nflowchart LR\n```');
    expect(wrapper.get('[data-part=widget] .result').text()).toBe('Sales');
    expect(widget).toHaveBeenCalledOnce();
    expect(wrapper.get('[data-part=picture] .app-picture').attributes()).toMatchObject({ 'data-src': 'hub://resources/hills.png', alt: 'Hills' });
    // the app asks before a picture from elsewhere loads, as in any Markdown
    expect(wrapper.get('[data-part=outside] .md').text()).toBe('![Web](https://example.com/x.png)');
    expect(page.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/svg/);
    expect(page.querySelector('.missing')?.textContent).not.toBe('');
    const copied = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: copied, configurable: true });
    await wrapper.get('[data-testid=document-copy]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid=document-copy]').text()).toBe('Copied');
  });

  it('keeps a widget running while the text around it changes', async () => {
    const widget = vi.fn(() => Promise.resolve({ result: null, title: 'Sales' }));
    const wrapper = show('Before.\n\n```widget\n{"widget": "widgets/sales"}\n```', { widget });
    const page = await load(wrapper);
    await wrapper.setProps({ source: 'Before, and more.\n\n```widget\n{"widget": "widgets/sales"}\n```' });
    await flushPromises();
    expect(page.body.textContent).toContain('and more');
    expect(widget).toHaveBeenCalledOnce();
  });

  it('writes a fence longer than any in it', () => {
    expect(fenced('mermaid', 'a')).toBe('```mermaid\na\n```');
    expect(fenced('mermaid', '````')).toBe('`````mermaid\n````\n`````');
  });
});

describe('before the page is there', () => {
  it('shows the text first, then the page in its place', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const wrapper = show('# One');
    expect(wrapper.get('.first').text()).toBe('text first');
    const page = await load(wrapper);
    vi.advanceTimersByTime(2_000);
    await flushPromises();
    expect(wrapper.find('.first').exists()).toBe(false);
    expect(wrapper.attributes('data-ready')).toBe('true');
    expect(page.querySelector('h1')?.textContent).toBe('One');
    expect(page.documentElement.dataset['theme']).toBe('light');
    document.documentElement.dataset['theme'] = 'dark';
    await flushPromises();
    expect(page.documentElement.dataset['theme']).toBe('dark');
    delete document.documentElement.dataset['theme'];
  });

  it('keeps the text when the hub can\'t write one, with its widgets run', async () => {
    const wrapper = show('# One', { read: () => Promise.reject(new Error('no such fn')) });
    await flushPromises();
    expect(wrapper.get('.first').text()).toBe('won\'t come');
    expect(wrapper.find('iframe').exists()).toBe(false);
    const draw = vi.fn(() => Promise.resolve({ result: null, title: 'Sales' }));
    const preview = mount(ArtifactPreview, {
      props: { kind: 'document', source: 'Text.\n\n```widget\n{"widget": "widgets/sales"}\n```', widget: draw },
      global: { provide: { [APP_COMPONENTS]: components, [RESULT_VIEW]: Result, [DOCUMENT_READER]: () => Promise.reject(new Error('no such fn')) } },
    });
    expect(draw).not.toHaveBeenCalled();
    await flushPromises();
    expect(draw).toHaveBeenCalledOnce();
    expect(preview.get('.md').text()).toBe('Text.');
  });

  it('leaves a slide\'s text to the app\'s Markdown', () => {
    const read = vi.fn(reader);
    const deck = mount(ArtifactPreview, { props: { kind: 'deck', source: '# One\n\nText' }, global: { provide: { [APP_COMPONENTS]: components, [DOCUMENT_READER]: read } } });
    expect(deck.find('.md').exists()).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('the reader', () => {
  it('asks for each font once, and finds library images first', async () => {
    const asked: Array<{ fn: string; args: unknown }> = [];
    const read = documentReader((fn, args) => {
      asked.push({ fn, args });
      if (fn === 'images/read') { return Promise.resolve({ uri: 'hub://resources/images/now.png' }); }
      const have = Array.isArray(args['have']) ? args['have'] : [];
      return Promise.resolve({ html: '<p>x</p>', fonts: [have.includes('Test 400') ? { name: 'Test 400' } : { name: 'Test 400', css: '@font-face { a }' }] });
    });
    expect(await read('![a](images:rec_01JIMG0000000000000000000)')).toEqual({ html: '<p>x</p>', fonts: ['@font-face { a }'] });
    expect(asked.map((one) => one.fn)).toEqual(['images/read', 'artifacts/preview']);
    expect(asked[1]?.args).toMatchObject({ source: '![a](hub://resources/images/now.png)' });
    expect((await read('Text')).fonts).toEqual(['@font-face { a }']);
    const last: unknown = expect.arrayContaining(['Test 400']);
    expect(asked.at(-1)?.args).toMatchObject({ have: last });
  });
});

describe('its pages', () => {
  const page = (pages: number): RenderedPage => ({ uri: ResourceUri.parse('hub://resources/p.png'), pages, width: 800, height: 1000 });

  it('draws them all, again for a new version, and says why it couldn\'t', async () => {
    const draw = vi.fn((_page: number) => Promise.resolve(page(3)));
    const wrapper = mount(DocumentPages, { props: { title: 'Plan', version: 1, changed: false, draw }, global: { provide: { [APP_COMPONENTS]: components } } });
    await flushPromises();
    expect(draw.mock.calls).toEqual([[1], [2], [3]]);
    expect(wrapper.findAll('img').map((img) => img.attributes('alt'))).toEqual(['Plan, page 1 of 3', 'Plan, page 2 of 3', 'Plan, page 3 of 3']);
    draw.mockResolvedValue(page(1));
    await wrapper.setProps({ version: 2 });
    await flushPromises();
    expect(wrapper.findAll('img')).toHaveLength(1);
    draw.mockRejectedValueOnce(new Error('No typesetter.'));
    await wrapper.setProps({ version: 3 });
    await flushPromises();
    expect(wrapper.get('[role=alert]').text()).toContain('No typesetter.');
    await wrapper.get('[data-testid=document-pages-retry]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role=alert]').exists()).toBe(false);
  });
});
