/**
 * What the check says of a document's front matter and directives beyond whether they can be read: names nothing
 * draws, attributes nothing reads and values out of range, merged cells that don't fit, ids used twice or never given,
 * breaks and landscape pages where a page can't change, headings the outline can't reach, spellings read as ours, a
 * pale accent, a logo that isn't a resource.
 */
import type { Heading, Nodes } from 'mdast';
import type { ContainerDirective, LeafDirective, TextDirective } from 'mdast-util-directive';
import type { Problem } from '../../shared/types.ts';
import { BOX_TONES, CALLOUTS, hexColor, TABLE_LOOKS } from '../../shared/deck-look.ts';
import { faintAccent, MAX_COLUMNS, readLength, resolveDocLook } from '../../shared/doc-look.ts';
import { CONTAINER_NAMES, INLINE_NAMES, LEAF_NAMES, PLANNED_NAMES } from './directives.ts';
import { figuresOf, floats, onlyImage, readHeight, readWidth } from './figures.ts';
import { misspelledKeys } from './front.ts';
import { columnsOf, readAlign, readLineHeight, readSpace } from './layout.ts';
import { childrenOf, plainText, walkTree, type ParsedDoc } from './parse.ts';
import { readWidths, tableOf } from './tables.ts';
import { SPAN_SIZES } from './typst.ts';

/** Callouts are taught as quotes, so lists of names give them last. */
const NAMES = {
  container: [...CONTAINER_NAMES.filter((name) => !PLANNED_NAMES.has(name) && !CALLOUTS.some((one) => one === name)), ...CALLOUTS].map((name) => `:::${name}`).join(', '),
  leaf: LEAF_NAMES.filter((name) => !PLANNED_NAMES.has(name)).map((name) => `::${name}`).join(', '),
  inline: INLINE_NAMES.filter((name) => !PLANNED_NAMES.has(name)).map((name) => `:${name}[…]`).join(', '),
};

/** Check a document's front matter: what can't be read (errors), and what reads badly (warnings). */
export function checkFront(doc: ParsedDoc, isResource: (uri: string) => boolean): Problem[] {
  const problems: Problem[] = doc.frontProblems.map(({ message }) => ({ severity: 'error', message, line: 1 }));
  const warn = (message: string) => { problems.push({ severity: 'warning', message, line: 1 }); };
  const yaml = doc.tree.children[0];
  if (yaml?.type === 'yaml') {
    for (const { written, key } of misspelledKeys(yaml.value)) { warn(`front matter \`${written}\` is not read: write it ${key}.`); }
  }
  const { accent, logo, titlePage, title, toc } = doc.front;
  if (accent !== undefined && faintAccent(accent)) { warn(`The accent ${accent} is hard to read on white paper (contrast under 3:1): pick a darker one.`); }
  if (logo !== undefined && !isResource(logo)) {
    problems.push({ severity: 'error', message: `The logo "${logo}" is not a resource uri: keep it as a hub resource first (hub/resource_import) and use its hub:// uri.`, line: 1 });
  }
  if (titlePage === true && title === undefined) { warn('front matter `titlePage` needs a `title` to show.'); }
  if (toc !== undefined && toc !== false && doc.sections.length === 0) { warn('front matter `toc` lists the headings, and this document has none.'); }
  return problems;
}

/** What an attribute takes, in words, and whether a value is it. */
interface Takes {
  readonly takes: string;
  readonly ok: (value: string) => boolean;
}
const oneOf = (names: readonly string[]): Takes => ({ takes: names.join(', '), ok: (value) => names.includes(value.toLowerCase()) });
const ANY: Takes = { takes: 'text', ok: () => true };
const LENGTH: Takes = { takes: 'a length (8cm, 2em, 20pt)', ok: (value) => readLength(value) !== undefined };
const WIDTHS: Takes = { takes: 'a part for each column (3,1,1)', ok: (value) => readWidths(value) !== undefined };
const SPACING: Readonly<Record<string, Takes>> = {
  align: { takes: 'left, center, right or justify', ok: (value) => readAlign(value) !== undefined },
  lineHeight: { takes: 'tight, normal, relaxed or 1 to 3', ok: (value) => readLineHeight(value) !== undefined },
  space: { takes: 'tight, normal, relaxed or a length (0.5em)', ok: (value) => readSpace(value) !== undefined },
};
const PICTURE: Readonly<Record<string, Takes>> = {
  width: { takes: 'a part of the text\'s width (60%) or a length (8cm, 300px)', ok: (value) => readWidth(value) !== undefined },
  height: { takes: 'a length (5cm, 200px)', ok: (value) => readHeight(value) !== undefined },
  align: oneOf(['left', 'center', 'right']), float: oneOf(['left', 'right']), caption: ANY,
};
const { align: _own, ...ALIGNED } = SPACING;

/** The attributes each directive reads, beside an id and classes. */
const ATTRIBUTES: Readonly<Record<string, Readonly<Record<string, Takes>>>> = {
  table: { look: oneOf(TABLE_LOOKS), widths: WIDTHS, caption: ANY, header: { takes: 'how many header rows (0 to 5)', ok: (value) => /^[0-5]$/.test(value) } },
  box: { tone: { takes: `${BOX_TONES.join(', ')} or a quoted colour ("#e0f2fe")`, ok: (value) => BOX_TONES.some((one) => one === value.toLowerCase()) || hexColor(value) !== undefined }, title: ANY, ...SPACING },
  columns: { count: { takes: `2 to ${String(MAX_COLUMNS)}`, ok: (value) => /^\d$/.test(value) && Number(value) >= 2 && Number(value) <= MAX_COLUMNS }, widths: WIDTHS, gap: LENGTH },
  block: SPACING, center: ALIGNED, right: ALIGNED, left: ALIGNED, justify: ALIGNED, landscape: {},
  ...Object.fromEntries(CALLOUTS.map((kind) => [kind, { title: ANY }])),
  space: { size: LENGTH }, toc: { depth: { takes: '1 to 6', ok: (value) => /^[1-6]$/.test(value) } }, pagebreak: {}, colbreak: {},
  span: { color: { takes: 'accent or a quoted colour ("#b91c1c")', ok: (value) => value === 'accent' || hexColor(value) !== undefined }, size: oneOf(Object.keys(SPAN_SIZES)) }, kbd: {}, mark: {},
};

/** What is wrong with the attributes something has. */
function attributeProblems(what: string, values: Readonly<Record<string, string>>, known: Readonly<Record<string, Takes>>): string[] {
  return Object.entries(values).flatMap(([name, value]) => {
    if (name === 'id' || name === 'class') { return []; }
    const takes = known[name];
    const names = Object.keys(known);
    if (takes === undefined) { return [`${what} doesn't read \`${name}\`${names.length === 0 ? '' : `: it takes ${names.join(', ')}`}.`]; }
    return takes.ok(value) ? [] : [`${what}: ${name}=${value === '' ? '""' : value} is not read: it takes ${takes.takes}.`];
  });
}

/** A directive's attributes as text. */
function valuesOf(node: ContainerDirective | LeafDirective | TextDirective): Record<string, string> {
  return Object.fromEntries(Object.entries(node.attributes ?? {}).flatMap(([name, value]) => (value === null || value === undefined ? [] : [[name, value]])));
}

/** What a container's own contents get wrong: a table's merges and widths, columns and their breaks. */
function contentProblems(node: ContainerDirective): Array<{ message: string; line?: number | undefined }> {
  if (node.name === 'table') {
    const spec = tableOf(node);
    if (spec === undefined) { return [{ message: ':::table holds no table: put a Markdown table in it, with an empty line before and after.' }]; }
    const widths = readWidths(valuesOf(node)['widths'])?.length ?? spec.grid.columns;
    return [
      ...spec.grid.problems,
      ...(widths === spec.grid.columns ? [] : [{ message: `:::table gives ${String(widths)} widths for ${String(spec.grid.columns)} columns: give one for each.` }]),
      ...(spec.rest.some((child) => child.type === 'table') ? [{ message: ':::table holds more than one table, and only the first takes its look: give each its own :::table.' }] : []),
    ];
  }
  if (node.name === 'columns') {
    const { count, pieces } = columnsOf(node);
    const written = valuesOf(node)['widths'];
    const widths = readWidths(written)?.length ?? count;
    return [
      ...(node.children.some((child) => child.type === 'containerDirective' && child.name === 'column') ? [{ message: ':::column inside :::columns is read as a column: write the text, with ::colbreak between the columns.' }] : []),
      ...(pieces.length > count ? [{ message: `:::columns has text for ${String(pieces.length)} columns but only ${String(count)} columns, so the rest goes below: set count, or take a ::colbreak out.` }] : []),
      ...(written !== undefined && pieces.length < 2 ? [{ message: ':::columns with widths needs a ::colbreak where each column starts; without one its columns are the same.' }] : []),
      ...(widths === count ? [] : [{ message: `:::columns gives ${String(widths)} widths for ${String(count)} columns: give one for each.` }]),
    ];
  }
  return [];
}

/** Check the pictures, fences and ids of a document: sizes, sides, captions, names used twice or never given. */
function checkFigures(doc: ParsedDoc): Problem[] {
  const problems: Problem[] = [];
  const say = (node: Nodes, message: string) => { const line = node.position?.start.line; problems.push({ severity: 'warning', message, ...(line === undefined ? {} : { line }) }); };
  const figures = figuresOf(doc.tree, resolveDocLook(doc.front));
  const ids = new Set<string>();
  const alone = new Set<Nodes>([...walkTree(doc.tree)].flatMap((node) => { const only = node.type === 'paragraph' ? onlyImage(node) : undefined; return only === undefined ? [] : [only]; }));
  let titled = false;
  for (const node of walkTree(doc.tree)) {
    if (node.type !== 'image' && node.type !== 'code' && node.type !== 'heading' && node.type !== 'containerDirective') { continue; }
    const id = node.type === 'containerDirective' ? valuesOf(node)['id'] : node.data?.attributes?.id;
    if (id !== undefined) {
      if (ids.has(id)) { say(node, `The id #${id} is used more than once: give each its own.`); }
      ids.add(id);
    }
    if (node.type === 'containerDirective' || node.type === 'heading') { continue; }
    const attributes = node.data?.attributes;
    if (attributes !== undefined) {
      const { values } = attributes;
      for (const message of attributeProblems(node.type === 'image' ? 'The picture' : `The ${node.lang ?? ''} fence`, values, PICTURE)) { say(node, message); }
      if (/^\d+(?:\.\d+)?\s*%$/.test(values['width'] ?? '') && Number.parseFloat(values['width'] ?? '') > 100) { say(node, `width=${values['width'] ?? ''} is wider than the text: it is drawn at 100%.`); }
    }
    if (node.type !== 'image') { continue; }
    if (attributes !== undefined && !alone.has(node) && !floats(node) && (attributes.id !== undefined || attributes.values['caption'] !== undefined || attributes.values['align'] !== undefined)) {
      say(node, 'A picture in a line of text shows no caption and takes no side: put it on a line of its own, or give it float=left or float=right.');
    }
    if (!titled && alone.has(node) && !figures.has(node) && (node.title ?? '') !== '') {
      titled = true;
      say(node, `The caption "${node.title ?? ''}" doesn't show in a document without any layout: put braces after the picture (![…](… "…"){width=100%}) to show it.`);
    }
  }
  for (const node of walkTree(doc.tree)) {
    if (node.type !== 'textDirective' || node.name !== 'ref') { continue; }
    const name = plainText(node).trim();
    if (!ids.has(name)) { say(node, `:ref[${name}] names nothing: ${ids.size === 0 ? 'no picture, table or heading has an id yet ({#name})' : `the ids are ${[...ids].slice(0, 20).join(', ')}`}.`); }
  }
  return problems;
}

/** Check a document's directives. */
export function checkDirectives(doc: ParsedDoc): Problem[] {
  const problems: Problem[] = [...doc.notes.map((note) => ({ severity: note.severity, message: note.message, line: note.line })), ...checkFigures(doc)];
  const planned = new Set<string>();
  const say = (node: Nodes, message: string) => { const line = node.position?.start.line; problems.push({ severity: 'warning', message, ...(line === undefined ? {} : { line }) }); };
  const later = (node: Nodes, colons: string, name: string, shows: string) => {
    if (planned.has(name)) { return; }
    planned.add(name);
    say(node, `${colons}${name} has no look yet: ${shows}.`);
  };
  /** \`where\`: the page itself, a landscape section, or inside something a page can't break in. */
  const visit = (node: Nodes, where: 'page' | 'landscape' | 'inside', box: string | undefined): void => {
    if (node.type === 'containerDirective' || node.type === 'leafDirective' || node.type === 'textDirective') {
      const known = ATTRIBUTES[node.name];
      const colons = { containerDirective: ':::', leafDirective: '::', textDirective: ':' }[node.type];
      for (const message of known === undefined ? [] : attributeProblems(`${colons}${node.name}`, valuesOf(node), known)) { say(node, message); }
    }
    let next = where;
    let inBox = box;
    if (node.type === 'containerDirective') {
      if (PLANNED_NAMES.has(node.name)) { later(node, ':::', node.name, 'its content shows without it'); } else if (!CONTAINER_NAMES.includes(node.name) && !(node.name === 'column' && box === ':::columns')) { say(node, `:::${node.name} is not known, so its content shows without it: use ${NAMES.container}.`); }
      if (node.name === 'landscape' && where !== 'page') { say(node, ':::landscape only turns the page at the top level of a document: move it out of what holds it.'); }
      for (const { message, line } of contentProblems(node)) { problems.push({ severity: 'warning', message, line: line ?? node.position?.start.line ?? 1 }); }
      next = where === 'page' && node.name === 'landscape' ? 'landscape' : 'inside';
      inBox = `:::${node.name}`;
    } else if (node.type === 'leafDirective') {
      if (PLANNED_NAMES.has(node.name)) { later(node, '::', node.name, 'it is left out'); }
      if (node.name === 'colbreak' && box !== ':::columns') { say(node, '::colbreak only works directly in :::columns: move it there, or take it out.'); }
      if (node.name === 'pagebreak' && where === 'inside') { say(node, '::pagebreak only works at the top level of a document (or in :::landscape): move it out of what holds it.'); }
    } else if (node.type === 'textDirective') {
      if (PLANNED_NAMES.has(node.name)) { later(node, ':', node.name, 'its text shows as written'); }
    } else if (node.type === 'paragraph') {
      const first = node.children[0];
      const leaf = first?.type === 'text' ? /^::([A-Za-z][\w-]*)(?:\[|\{|\s*$)/.exec(first.value) : null;
      // one by a name we have is text on purpose: it was written \::pagebreak
      if (leaf !== null && !LEAF_NAMES.includes(leaf[1] ?? '')) { say(node, `::${leaf[1] ?? ''} is not known, so it shows as text: use ${NAMES.leaf}.`); }
    } else if (node.type === 'text') {
      const inline = /(?:^|[^\w:]):([A-Za-z][\w-]*)\[/.exec(node.value);
      if (inline !== null && !INLINE_NAMES.includes(inline[1] ?? '')) { say(node, `:${inline[1] ?? ''}[…] is not known, so it shows as text: use ${NAMES.inline}.`); }
    } else if (node.type === 'heading') {
      boxed(node, inBox);
    }
    if (node.type !== 'root' && node.type !== 'containerDirective') { next = 'inside'; }
    for (const child of childrenOf(node)) { visit(child, next, inBox); }
  };
  const boxed = (node: Heading, holder: string | undefined): void => {
    if (holder !== undefined) { say(node, `The heading "${plainText(node).trim()}" is inside ${holder}, so it is no section of its own (artifacts/doc_outline doesn't list it): put it before the container if you will change it by section.`); }
  };
  visit(doc.tree, 'page', undefined);
  return problems;
}
