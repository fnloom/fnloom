/**
 * What the check says of a document's front matter and directives beyond whether they can be read: names nothing
 * draws, breaks and landscape pages where a page can't change, headings the outline can't reach, spellings read as
 * ours, a pale accent, a logo that isn't a resource.
 */
import type { Heading, Nodes } from 'mdast';
import type { Problem } from '../../shared/types.ts';
import { CALLOUTS } from '../../shared/deck-look.ts';
import { faintAccent } from '../../shared/doc-look.ts';
import { CONTAINER_NAMES, INLINE_NAMES, LEAF_NAMES, PLANNED_NAMES } from './directives.ts';
import { misspelledKeys } from './front.ts';
import { childrenOf, plainText, type ParsedDoc } from './parse.ts';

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

/** Check a document's directives. */
export function checkDirectives(doc: ParsedDoc): Problem[] {
  const problems: Problem[] = doc.notes.map((note) => ({ severity: note.severity, message: note.message, line: note.line }));
  const planned = new Set<string>();
  const say = (node: Nodes, message: string) => { const line = node.position?.start.line; problems.push({ severity: 'warning', message, ...(line === undefined ? {} : { line }) }); };
  const later = (node: Nodes, colons: string, name: string, shows: string) => {
    if (planned.has(name)) { return; }
    planned.add(name);
    say(node, `${colons}${name} has no look yet: ${shows}.`);
  };
  /** \`where\`: the page itself, a landscape section, or inside something a page can't break in. */
  const visit = (node: Nodes, where: 'page' | 'landscape' | 'inside', box: string | undefined): void => {
    let next = where;
    let inBox = box;
    if (node.type === 'containerDirective') {
      if (PLANNED_NAMES.has(node.name)) { later(node, ':::', node.name, 'its content shows without it'); } else if (!CONTAINER_NAMES.includes(node.name)) { say(node, `:::${node.name} is not known, so its content shows without it: use ${NAMES.container}.`); }
      if (node.name === 'landscape' && where !== 'page') { say(node, ':::landscape only turns the page at the top level of a document: move it out of what holds it.'); }
      next = where === 'page' && node.name === 'landscape' ? 'landscape' : 'inside';
      inBox = `:::${node.name}`;
    } else if (node.type === 'leafDirective') {
      if (PLANNED_NAMES.has(node.name)) { later(node, '::', node.name, 'it is left out'); }
      if (node.name === 'pagebreak' && where === 'inside') { say(node, '::pagebreak only works at the top level of a document (or in :::landscape): move it out of what holds it.'); }
    } else if (node.type === 'textDirective') {
      if (PLANNED_NAMES.has(node.name)) { later(node, ':', node.name, 'its text shows as written'); }
    } else if (node.type === 'paragraph') {
      const first = node.children[0];
      const leaf = first?.type === 'text' ? /^::([A-Za-z][\w-]*)(?:\[|\{|\s*$)/.exec(first.value) : null;
      if (leaf !== null) { say(node, `::${leaf[1] ?? ''} is not known, so it shows as text: use ${NAMES.leaf}.`); }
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
