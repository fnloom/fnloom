/**
 * Template slots: the types read from a gin definition, the syntax (values, repeats, conditions, formatters, scopes,
 * lone tags taking their line), what is refused or left alone, and each text kind filled with its values escaped for
 * the place they land. Hostile values are put through the real parsers (mdast, YAML, parse5, Mermaid) and must stay text.
 */
import { Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { checkMermaidHere } from '../server/mermaid/check.ts';
import { diagramOutline, drawPure } from '../server/mermaid/draw.ts';
import { parseDeck } from '../server/deck/parse.ts';
import { parseDoc, plainText, walkTree } from '../server/markdown/parse.ts';
import { attr, elements, parsePage, textOf as htmlText } from '../server/page/tree.ts';
import { fillTemplate, inCode, safeUrl, type Filled, type TextKind } from './slot-fill.ts';
import { formatDate, readSlots, requiredSlots, sampleOf, slotRows, slotTypes, MAX_REPEATS } from './slots.ts';

const T = { name: 'text' };
const opt = (type: Json): Json => ({ name: 'optional', generic: { T: type } });
const list = (type: Json): Json => ({ name: 'list', generic: { V: type } });
const obj = (props: Record<string, Json>): Json => ({ name: 'obj', props: Object.fromEntries(Object.entries(props).map(([name, type]) => [name, { type }])) });

const SLOTS = obj({
  name: T, client: obj({ name: T, city: opt(T) }), items: list(obj({ name: T, price: { name: 'artifacts/Money' }, qty: { name: 'num' } })), tags: list(T),
  total: { name: 'artifacts/Money' }, due: { name: 'date' }, at: { name: 'timestamp' }, paid: opt({ name: 'bool' }), body: { name: 'artifacts/Markdown' }, notes: { name: 'hub/LongText' },
  logo: { name: 'artifacts/Picture' }, link: T, data: { name: 'any' }, qty: { name: 'num' }, lang: T, width: { name: 'num' },
});

/** Fill a source; what is refused comes back as problems. */
const fillAll = (kind: TextKind, source: string, values: Json, partial = false): Filled => fillTemplate(kind, source, SLOTS, values, partial);
const doc = (source: string, values: Json): string => fillAll('document', source, values).source;
const page = (source: string, values: Json): string => fillAll('page', source, values).source;
const read = (source: string) => readSlots(source, [{ type: slotTypes(SLOTS).root, path: '' }]);
const errors = (source: string): string[] => read(source).problems.filter((problem) => problem.severity === 'error').map((problem) => problem.message);

describe('slot types', () => {
  it('reads a definition into rows with what is required, defaults in and wrappers off', () => {
    const { root, problems } = slotTypes({ name: 'obj', props: { a: { docs: 'The a', type: T }, b: { type: opt(T) }, c: { type: T, default: { kind: 'new', type: T, value: 'x' } }, d: { type: list(obj({ e: { name: 'num' } })) } } });
    expect(problems).toEqual([]);
    expect(slotRows(root)).toEqual([
      { path: 'a', type: 'text', docs: 'The a', required: true }, { path: 'b', type: 'text', docs: '', required: false }, { path: 'c', type: 'text', docs: '', required: false },
      { path: 'd', type: 'list', docs: '', required: true }, { path: 'd[].e', type: 'num', docs: '', required: true },
    ]);
    expect(requiredSlots(root)).toEqual(['a', 'd']);
    expect(sampleOf(root, '', { a: 'Mine' })).toEqual({ a: 'Mine', b: 'B', c: 'x', d: [{ e: 1 }, { e: 1 }] });
  });

  it('says what a slot can\'t be', () => {
    expect(slotTypes(T).problems[0]).toContain('gin object type');
    expect(slotTypes(obj({ a: { name: 'fn' } })).problems[0]).toContain('"fn"');
    expect(slotTypes(Json.parse(JSON.parse('{"name":"obj","props":{"__proto__":{"type":{"name":"text"}},"constructor":{"type":{"name":"text"}},"a b":{"type":{"name":"text"}}}}'))).problems.length).toBeGreaterThan(1);
    expect(slotTypes(undefined).root.fields?.size).toBe(0);
  });
});

describe('the syntax', () => {
  it('writes values, repeats, conditions and formatters', () => {
    expect(doc('Hi {{name}} of {{client.name}}, {{ client.city }}', { name: 'Ada', client: { name: 'Acme' } })).toBe('Hi Ada of Acme, ');
    expect(doc('{{#each items}}{{@number}}/{{@index}} {{name}} {{price}} for {{client.name}}; {{/each}}', { client: { name: 'Acme' }, items: [{ name: 'A', price: 1 }, { name: 'B', price: 2.5 }] }))
      .toBe('1/0 A \\$1.00 for Acme; 2/1 B \\$2.50 for Acme; ');
    expect(doc('{{#each tags}}[{{this}}]{{/each}} {{tags}} {{list tags " / "}}', { tags: ['a', 'b'] })).toBe('[a][b] a, b a / b');
    expect(doc('{{#if paid}}Paid{{else}}Due{{/if}}', { paid: false })).toBe('Due');
    expect(doc('{{#if tags}}some{{/if}}{{#if qty}}q{{/if}}', { tags: [], qty: 0 })).toBe('');
    expect(doc('{{money total "EUR"}} {{money qty GBP}} {{number total}} {{number total 2}} {{upper name}} {{lower name}}', { total: 1234.5, qty: 2, name: 'Ada' })).toBe('€1,234.50 £2.00 1,234.5 1,234.50 ADA ada');
    expect(doc('{{due}} {{date due}} {{date due "D MMM YY"}} {{date at "YYYY-MM-DD HH:mm"}}', { due: '2026-03-01', at: '2026-03-01T14:05:00Z' })).toBe('2026-03-01 1 March 2026 1 Mar 26 2026-03-01 14:05');
    expect(formatDate('2026-03-01', 'dddd DD/MM h A')).toBe('Sunday 01/03 12 AM');
    expect(formatDate('soon', 'D')).toBe('soon');
  });

  it('takes a lone tag\'s line with it, so a table\'s row repeats with nothing between', () => {
    const table = '| Item | Price |\n|---|---|\n{{#each items}}\n| {{name}} | {{money price}} |\n{{/each}}\n| Total | {{total}} |\n';
    const filled = doc(table, { items: [{ name: 'A|B', price: 1 }, { name: 'C\nD', price: 2 }], total: 3 });
    expect(filled).toBe('| Item | Price |\n|---|---|\n| A\\|B | \\$1.00 |\n| C D | \\$2.00 |\n| Total | \\$3.00 |\n');
    expect(doc('A\n{{#if paid}}\nyes\n{{else}}\nno\n{{/if}}\nB', { paid: true })).toBe('A\nyes\nB');
    expect(doc('{{#each items}}\r\n- {{name}}\r\n{{/each}}\r\n', { items: [{ name: 'A' }, { name: 'B' }] })).toBe('- A\r\n- B\r\n');
  });

  it('nests repeats, the item\'s own names first', () => {
    const slots = obj({ name: T, groups: list(obj({ name: T, rows: list(obj({ cell: T })) })) });
    const filled = fillTemplate('document', '{{#each groups}}{{name}}:{{#each rows}}{{cell}}{{@number}}{{/each}} {{/each}}{{name}}', slots, { name: 'Top', groups: [{ name: 'G', rows: [{ cell: 'x' }, { cell: 'y' }] }, { name: 'H', rows: [] }] });
    expect(filled.source).toBe('G:x1y2 H: Top');
  });

  it('leaves alone what isn\'t declared, with one warning for each, and blocks of it as they pair', () => {
    const source = 'A{{other}} {{other}} {{#each rows}}{{name}}{{/each}} {{#if x.y}}a{{else}}b{{/if}} {{ a + b }} {{}} {{"x"}}';
    const found = read(source);
    expect([...found.undeclared]).toEqual(['other', 'rows', 'x.y']);
    expect(found.problems.map((problem) => problem.severity)).toEqual(['warning', 'warning', 'warning']);
    expect(doc(source, { name: 'N' })).toBe(source.replace('{{name}}', 'N'));
    expect(read('{{client.phone}}').undeclared.has('client.phone')).toBe(true);
    expect(read('{{this}} {{@index}}').undeclared.size).toBe(2);
  });

  it('refuses tags that don\'t pair and slots written the wrong way, each with its line', () => {
    expect(errors('a\n{{#each items}}x')[0]).toContain('never closed');
    expect(read('a\n{{#each items}}x').problems[0]?.line).toBe(2);
    expect(errors('{{/each}}')[0]).toContain('no block open');
    expect(errors('{{#each items}}{{/if}}{{/each}}')[0]).toContain('closes nothing');
    expect(errors('{{#each items}}{{else}}{{/each}}')[0]).toContain('belongs once');
    expect(errors('{{#if paid}}{{else}}{{else}}{{/if}}')[0]).toContain('belongs once');
    expect(errors('{{else}}')[0]).toContain('no block');
    expect(errors('{{#with client}}')[0]).toContain('there is no');
    expect(errors('{{#each}}{{/each}}')[0]).toContain('needs one path');
    expect(errors('{{#each name}}{{/each}}')[0]).toContain('not a list');
    expect(errors('{{client}}')[0]).toContain('is a group');
    expect(errors('{{items}}')[0]).toContain('repeat over it');
    expect(errors('{{list items}}')[0]).toContain('list of groups');
    expect(errors('{{shout name}}')[0]).toContain('no formatter');
    expect(errors('{{money name}}')[0]).toContain('money takes');
    expect(errors('{{money total "Euro"}}')[0]).toContain('currency code');
    expect(errors('{{number total "x"}}')[0]).toContain('decimals');
    // nothing of a broken source is lost
    expect(doc('a {{#if paid}}b {{#each items}}c', { paid: true, items: [] })).toBe('a {{#if paid}}b {{#each items}}c');
  });

  it('keeps what has no value as written when the model fills the rest', () => {
    const filled = fillAll('document', '{{name}} {{client.name}}\n{{#each items}}\n- {{name}} {{price}}\n{{/each}}\n{{#each tags}}{{this}}{{/each}}', { name: 'Ada', items: [{ name: 'A' }] }, true);
    expect(filled.source).toBe('Ada {{client.name}}\n- A {{price}}\n{{#each tags}}{{this}}{{/each}}');
    expect(filled.unfilled).toEqual(['client.name', 'items[].price', 'tags']);
  });

  it('never reads a value again as a template, nor reaches a prototype', () => {
    expect(doc('{{name}} {{client.name}}', { name: '{{client.name}}', client: { name: 'secret' } })).toBe('\\{\\{client.name\\}\\} secret');
    for (const path of ['constructor', '__proto__', 'client.constructor', 'client.__proto__.x', 'name.length', 'toString']) {
      expect(doc(`{{${path}}}`, { name: 'x', client: { name: 'y' } })).toBe(`{{${path}}}`);
    }
    // a declared field that only the prototype has gives nothing
    expect(fillTemplate('document', '[{{valueOf}}]', obj({ valueOf: opt(T) }), {}).source).toBe('[]');
    expect(doc('\uE0000\uE001 {{name}}', { name: 'x' })).toBe('0 x');
  });

  it('caps what values may repeat', () => {
    expect(() => doc('{{#each tags}}x{{/each}}', { tags: Array.from({ length: MAX_REPEATS + 1 }, () => 'a') })).toThrow(/more than/);
  });
});

describe('documents', () => {
  const HOSTILE = '# H\n- a\n1. b\n> q\n```js\n---\n***\n===\n<script>alert(1)</script> [x](javascript:alert(1)) ![i](http://e.test/x.png) *b* `c` $m$ | :::note\n:ref[x] {a=b} &amp; ~~s~~';

  it('keeps a hostile value plain text on its own line and in one', () => {
    for (const source of ['{{notes}}', 'Say {{notes}} now', '# {{notes}}', '- {{notes}}', '> {{notes}}', '| {{notes}} |\n|---|\n| {{notes}} |', '**{{notes}}**']) {
      const tree = parseDoc(doc(source, { notes: HOSTILE })).tree;
      const kinds = [...walkTree(tree)].map((node) => node.type);
      // an address in plain text is a link to itself, as anywhere in Markdown; nothing else is
      for (const node of walkTree(tree)) { if (node.type === 'link') { expect(node.url).toBe('http://e.test/x.png'); } }
      for (const kind of ['html', 'code', 'inlineCode', 'image', 'emphasis', 'delete', 'math', 'inlineMath', 'thematicBreak']) { expect(kinds, `${kind} in ${source}`).not.toContain(kind); }
      expect(plainText(tree).replace(/\s+/g, ' ')).toContain('<script>alert(1)</script> [x](javascript:alert(1))');
      expect(kinds.filter((kind) => kind === 'heading')).toHaveLength(source.startsWith('#') ? 1 : 0);
      expect(kinds.filter((kind) => kind === 'list')).toHaveLength(source.startsWith('-') ? 1 : 0);
    }
  });

  it('keeps the lines of long text, and Markdown as markup when the slot says so', () => {
    expect(doc('{{notes}}', { notes: 'One\nTwo\n\nThree' })).toBe('One\\\nTwo\n\nThree');
    expect(doc('{{body}}', { body: '## Hi\n\n- a' })).toBe('## Hi\n\n- a');
    expect(doc('| {{body}} |', { body: 'a|b\nc' })).toBe('| a\\|b c |');
  });

  it('quotes front matter so a value can\'t add a key', () => {
    const front = '---\ntitle: Invoice for {{name}}\nauthor: {{client.name}}\ndate: "{{due}}"\nsub: \'{{name}}\'\nn: {{qty}}\n---\n{{name}}';
    const filled = doc(front, { name: 'A: "b" \'c\' # d', client: { name: 'x\npaper: a4' }, due: '2026-03-01', qty: 3 });
    const parsed = parseDoc(filled);
    expect(parsed.frontProblems).toEqual([]);
    expect(parsed.front).toEqual({ title: 'Invoice for A: "b" \'c\' # d', author: 'x paper: a4', date: '2026-03-01' });
    expect(filled).toContain('\nn: 3\n');
    expect(doc('---\nauthor: {{client.city}}\n---\n', {})).toBe('---\nauthor: \n---\n');
  });

  it('writes addresses, pictures, code and attributes for where they are', () => {
    expect(doc('[x]({{link}})', { link: 'https://a.test/x (1)' })).toBe('[x](https://a.test/x%20%281%29)');
    for (const bad of ['javascript:alert(1)', ' java\nscript:alert(1)', 'JAVASCRIPT://%0aalert(1)', 'data:text/html,<script>', 'vbscript:x', 'blob:x']) { expect(doc('[x]({{link}})', { link: bad })).toBe('[x]()'); }
    expect(doc('[x]({{lang}}{{link}})', { lang: 'javascript', link: ':alert(1)' })).not.toContain('javascript:');
    expect(doc('[x]({{lang}}:{{link}})', { lang: 'javascript', link: 'alert(1)' })).toBe('[x](:alert%281%29)');
    expect(doc('{{logo}} ![L]({{logo}})', { logo: 'hub://resources/a b.png' })).toBe('![Logo](hub://resources/a%20b.png) ![L](hub://resources/a%20b.png)');
    expect(doc('`{{name}}`', { name: 'a`b' })).toBe('`a\'b`');
    expect(doc('```{{lang}}\n{{notes}}\n```', { lang: 'js x', notes: 'a\n```\n# b' })).toBe('```jsx\na\n` ``\n# b\n```');
    expect(doc('![a](hub://x){width={{width}} title={{name}} alt="{{name}}"}', { width: 40, name: 'a "b" }' })).toBe('![a](hub://x){width=40 title="a \'b\' " alt="a \'b\' "}');
    expect(doc('```widget\n{"widget": "widgets/x", "args": {"region": "{{name}}", "n": {{qty}}, "d": {{data}}}}\n```', { name: 'a"b', qty: 2, data: { a: [1] } })).toContain('{"region": "a\\"b", "n": 2, "d": {"a":[1]}}');
  });

  it('fills a diagram in a document as a diagram', async () => {
    const filled = doc('```mermaid\nflowchart LR\n  A[{{name}}] --> B["{{notes}}"]\n```', { name: 'x] --> C[y', notes: 'a"; click B "javascript:alert(1)' });
    const fence = parseDoc(filled).tree.children[0];
    if (fence?.type !== 'code') { throw new Error('no fence'); }
    expect(await checkMermaidHere(fence.value)).toMatchObject({ ok: true });
    expect(diagramOutline(fence.value).nodes.map((node) => node.id)).toEqual(['A', 'B']);
  });
});

describe('decks', () => {
  it('repeats slides with ids of their own, and a value can\'t start a slide or set a directive', () => {
    const source = '---\ntitle: {{name}}\n---\n<!-- slide: first -->\n# {{name}}\n<!-- notes: {{notes}} -->\n{{#each items}}\n\n---\n<!-- slide: item -->\n# {{name}}\n\n{{body}}\n{{/each}}\n';
    const filled = fillAll('deck', source, { name: 'Hi --> x', notes: 'a --> <!-- layout: title --> b', body: 'x\n\n---\n\n<!-- slide: evil -->\ny', items: [{ name: '---' }, { name: '<!-- layout: quote -->' }] });
    const deck = parseDeck(filled.source);
    expect(deck.slides.map((slide) => [slide.id, slide.layout])).toEqual([['first', 'content'], ['item', 'content'], ['item-2', 'content']]);
    expect(deck.front.title).toBe('Hi --> x');
    expect(deck.slides[0]?.notes).toBe('a - !- layout: title - b');
  });

  it('drops the empty slide a repeat ending in --- leaves', () => {
    const filled = fillAll('deck', '{{#each tags}}\n# {{this}}\n\n---\n{{/each}}\n', { tags: ['A', 'B'] });
    expect(parseDeck(filled.source).slides.map((slide) => slide.title)).toEqual(['A', 'B']);
  });
});

describe('pages', () => {
  const HOSTILE = '"\'><script>alert(1)</script><img src=x onerror=alert(1)>&lt;';
  /** Every element of a filled page, and its attributes' names. */
  const tags = (html: string): string[] => [...elements(parsePage(html).document)].flatMap((element) => [element.tagName, ...element.attrs.map((one) => `${element.tagName}@${one.name}`)]);

  it('escapes text and attributes, so a value adds no element or attribute', () => {
    const source = '<!doctype html><title>{{name}}</title><!-- {{name}} --><h1 title="{{name}}" data-x=\'{{name}}\'>{{name}}</h1><textarea>{{name}}</textarea>';
    const filled = page(source, { name: HOSTILE });
    expect(tags(filled)).toEqual(tags(source));
    const h1 = [...elements(parsePage(filled).document)].find((element) => element.tagName === 'h1');
    if (h1 === undefined) { throw new Error('no h1'); }
    expect(attr(h1, 'title')).toBe(HOSTILE);
    expect(attr(h1, 'data-x')).toBe(HOSTILE);
    expect(htmlText(h1)).toBe(HOSTILE);
  });

  it('drops script addresses, whoever writes the scheme', () => {
    const href = (html: string): string | undefined => { const link = [...elements(parsePage(html).document)].find((element) => element.tagName === 'a'); return link === undefined ? undefined : attr(link, 'href'); };
    expect(href(page('<a href="{{link}}">x</a>', { link: 'https://a.test/?a=1&b=2' }))).toBe('https://a.test/?a=1&b=2');
    expect(href(page('<a href="{{link}}">x</a>', { link: ' java\tscript:alert(1)' }))).toBe('#');
    expect(href(page('<a href="{{lang}}{{link}}">x</a>', { lang: 'javascript', link: ':alert(1)' }))).toBe('javascript%3Aalert(1)');
    expect(href(page('<a href="{{lang}}:{{link}}">x</a>', { lang: 'javascript', link: 'alert(1)' }))).toMatch(/^#/);
    expect(href(page('<a href="/find?q={{name}}">x</a>', { name: 'a b"\uD800' }))).toBe('/find?q=a%20b%22');
    expect(safeUrl('data:image/png;base64,AA')).toBe('data:image/png;base64,AA');
  });

  it('puts only JSON in a script, only where a value stands', () => {
    const filled = page('<script>const d = {{json items}}; const x = {{data}};</script><script type="application/json">{{data}}</script>', { items: [{ name: '</script><script>alert(1)</script><!--' }], data: { a: '\u2028', b: "'" } });
    expect(tags(filled).filter((tag) => tag === 'script')).toHaveLength(2);
    expect(filled).toContain('const d = [{"name":"\\u003c/script\\u003e');
    expect(filled).toContain('"a":"\\u2028"');
    const refused = (source: string): string | undefined => fillAll('page', source, { name: '";alert(1)//', data: '";alert(1)//', link: 'x' }).problems[0]?.message;
    expect(refused('<script>const a = {{name}};</script>')).toContain('only JSON');
    for (const bad of ['"{{data}}"', '\'{{data}}\'', '`{{data}}`', '// {{data}}', '/* {{data}} */', '/a{{data}}/', '`${"{{data}}"}`']) { expect(refused(`<script>const a = ${bad};</script>`), bad).toContain('inside a string or a comment'); }
    expect(refused('<script>const r = /"/; const a = `${b ? {} : {{data}}}`; const s = "it\\"s"; f({{json name}})</script>')).toBeUndefined();
    expect(refused('<p onclick="f({{json data}})">')).toContain('runs as code');
    expect(refused('<iframe srcdoc="{{name}}">')).toContain('runs as code');
    expect(refused('<p title={{name}}>')).toContain('put quotes');
    expect(refused('<p {{name}}>')).toContain('put quotes');
    expect(inCode('a = b / c; ')).toBe(true);
    expect(page('<script>const a = {{json client}};</script>', {})).toBe('<script>const a = null;</script>');
  });

  it('puts only plain values in CSS', () => {
    expect(page('<style>:root{--accent:{{lang}}}</style><p style="color:{{lang}}">x</p>', { lang: '#0f766e' })).toBe('<style>:root{--accent:#0f766e}</style><p style="color:#0f766e">x</p>');
    for (const bad of ['red;} body{display:none', 'url(https://e.test)', '</style><script>']) { expect(fillAll('page', '<style>a{color:{{lang}}}</style>', { lang: bad }).problems[0]?.message).toContain('CSS'); }
  });

  it('leaves the rest of a page exactly as it was', () => {
    const source = '<!doctype html>\n<html>\n<body class=a data-b>\n<!-- c --><p>1 < 2 {{ vue }}</p>\n<script>\nif (a < b) { x = "{{" + "}}"; }\n</script>\n</body>\n</html>\n<p>{{name}}';
    expect(page(source, { name: 'x' })).toBe(source.replace('{{name}}', 'x'));
  });
});

describe('diagrams', () => {
  it('quotes a whole label and codes the rest, and the diagram still parses with what was in it', async () => {
    const hostile = 'end"] --> Z[x]; %% c\nclick A "javascript:alert(1)" {x} |y| `z` #35;';
    const source = 'flowchart TD\n  A[{{name}}] -->|{{name}}| B{ {{name}} }\n  B --> C[Order {{name}}]\n  C --> D("{{name}}")\n  D --> E{{other}}';
    const filled = fillAll('diagram', source, { name: hostile });
    expect(await checkMermaidHere(filled.source)).toMatchObject({ ok: true });
    expect(diagramOutline(filled.source).nodes.map((node) => node.id)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(filled.source).toContain('E{{other}}');
    for (const other of ['sequenceDiagram\n  A->>B: {{name}}', 'pie title {{name}}\n  "{{name}}" : {{qty}}', 'gantt\n  title {{name}}\n  section S\n  {{name}} :a1, {{due}}, 3d']) {
      expect(await checkMermaidHere(fillAll('diagram', other, { name: 'a; b # c "d"', qty: 3, due: '2026-03-01' }).source), other).toMatchObject({ ok: true });
    }
  });

  it('draws the codes as the characters they stand for without a browser', () => {
    const svg = drawPure(fillAll('diagram', 'flowchart LR\n  A[{{name}}] --> B[No. {{name}}]', { name: 'x "y" (z)' }).source);
    expect(svg).toContain('>x &#34;y&#34; &#40;z&#41;</text>');
  });
});
