/**
 * The check every write returns, and `artifacts/check`: problems with where they are, errors first (the root error
 * before what follows from it), capped so a model reads the few that matter. Documents: front matter, directives, Mermaid fences
 * (parsed), widget fences (read), pictures (hub resources only), maths, heading levels, raw HTML. Diagrams: Mermaid's
 * own parse, and whether it can be drawn here. Sheets: the workbook evaluated, every erring cell (sheet/check.ts).
 * Decks: structure, embeds and how full each slide is (deck/check.ts). Pages: parse, outside references, storage
 * (page/check.ts).
 */
import { IMAGE_LINK } from '@fnloom/system-images';
import { readWidgetFence } from '../shared/embeds.ts';
import type { ArtifactKind, CheckResult, Problem } from '../shared/types.ts';
import type { MermaidCheck } from './mermaid/check.ts';
import { diagramKeyword, drawsWithoutBrowser, PURE_TYPE_NAMES } from './mermaid/draw.ts';
import { checkDirectives, checkFront } from './markdown/check.ts';
import { parseDoc, plainText, walkTree, wordCount } from './markdown/parse.ts';
import { typstMaths } from './markdown/typst-maths.ts';
import { checkDeck } from './deck/check.ts';
import { checkPage } from './page/check.ts';
import { checkSheet } from './sheet/check.ts';

/** What checks need from outside: Mermaid's parser, and whether the web system's browser can draw. */
export interface CheckDeps {
  mermaid(source: string): Promise<MermaidCheck>;
}

/** Whether an image URL is one the converters read: a resource URI (hub or a system's), never the web. */
export function isResourceUri(url: string): boolean {
  return (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !/^https?:\/\//i.test(url)) || IMAGE_LINK.test(url);
}

/** Problems in order (errors first, then by line), capped, as a check. */
export function checkOf(problems: readonly Problem[], cap: number): CheckResult {
  const errors = problems.filter((problem) => problem.severity === 'error');
  const warnings = problems.filter((problem) => problem.severity === 'warning');
  const byLine = (a: Problem, b: Problem) => (a.line ?? 0) - (b.line ?? 0);
  const ordered = [...errors.sort(byLine), ...warnings.sort(byLine)].slice(0, cap);
  return { ok: errors.length === 0, errors: errors.length, warnings: warnings.length, problems: ordered };
}

/** A diagram's note when nothing here can draw it without the web system's browser. */
export function browserOnly(source: string): string {
  const type = diagramKeyword(source) || 'this';
  return `${type} diagrams are drawn by the web system's browser (when the web system is installed); without it only ${PURE_TYPE_NAMES} diagrams draw.`;
}

/** Check a diagram. */
async function checkDiagram(source: string, deps: CheckDeps): Promise<Problem[]> {
  if (source.trim() === '') { return [{ severity: 'error', message: 'The diagram is empty: start with its type (flowchart TD, sequenceDiagram, …).' }]; }
  const parsed = await deps.mermaid(source);
  if (!parsed.ok) { return [{ severity: 'error', message: parsed.message, ...(parsed.line === undefined ? {} : { line: parsed.line }) }]; }
  return drawsWithoutBrowser(source) ? [] : [{ severity: 'warning', message: browserOnly(source) }];
}

/** Check a document. */
async function checkDocument(source: string, deps: CheckDeps): Promise<Problem[]> {
  const doc = parseDoc(source);
  const problems: Problem[] = [...checkFront(doc, isResourceUri), ...checkDirectives(doc)];
  if (wordCount(plainText(doc.tree)) === 0 && !doc.tree.children.some((node) => node.type === 'code')) {
    problems.push({ severity: 'warning', message: 'The document is empty.' });
  }
  let lastLevel = 0;
  let rawHtml = 0;
  const mermaid: Array<Promise<Problem[]>> = [];
  for (const node of walkTree(doc.tree)) {
    const line = node.position?.start.line;
    const at = line === undefined ? {} : { line };
    if (node.type === 'heading') {
      if (lastLevel > 0 && node.depth > lastLevel + 1) {
        problems.push({ severity: 'warning', message: `The heading "${plainText(node).trim()}" jumps from level ${String(lastLevel)} to ${String(node.depth)}.`, ...at });
      }
      lastLevel = node.depth;
    } else if (node.type === 'html') {
      rawHtml += 1;
      if (rawHtml === 1) { problems.push({ severity: 'warning', message: 'Raw HTML is not carried to PDF or Word and is left out of exports: write it as Markdown.', ...at }); }
    } else if (node.type === 'image') {
      if (/^https?:\/\//i.test(node.url)) {
        problems.push({ severity: 'error', message: `The picture ${node.url} is on the web: keep it as a hub resource first (hub/resource_import) and use its hub:// uri.`, ...at });
      } else if (!isResourceUri(node.url)) {
        problems.push({ severity: 'error', message: `The picture "${node.url}" is not a resource uri: use a hub resource (hub://…), a file a system serves (file:///…) or an image of the library (images:rec_…).`, ...at });
      }
    } else if (node.type === 'math' || node.type === 'inlineMath') {
      const made = typstMaths(node.value);
      if ('problem' in made) { problems.push({ severity: 'warning', message: `The maths "${node.value.trim().slice(0, 50)}" can't be read for PDF: ${made.problem}. A PDF shows it as it is written, so write it with plain LaTeX maths commands.`, ...at }); }
    } else if (node.type === 'code' && node.lang === 'widget') {
      const read = readWidgetFence(node.value);
      if (!read.ok) { problems.push({ severity: 'error', message: read.problem, ...at }); }
    } else if (node.type === 'code' && node.lang === 'mermaid') {
      const start = line ?? 0;
      mermaid.push(checkDiagram(node.value, deps).then((found) => found.map((problem) => ({
        ...problem, message: `In the diagram on line ${String(start)}: ${problem.message}`,
        // the fence's own line is the opening ```; the diagram's lines follow it
        ...(problem.line === undefined ? at : { line: start + problem.line }),
      }))));
    }
  }
  for (const found of await Promise.all(mermaid)) { problems.push(...found); }
  return problems;
}

/** Check a source of a kind. */
export async function checkSource(kind: ArtifactKind, source: string, deps: CheckDeps, cap: number): Promise<CheckResult> {
  switch (kind) {
    case 'document': return checkOf(await checkDocument(source, deps), cap);
    case 'diagram': return checkOf(await checkDiagram(source, deps), cap);
    case 'sheet': return checkOf(checkSheet(source).problems, cap);
    case 'deck': return checkOf(await checkDeck(source, deps), cap);
    case 'page': return checkOf(checkPage(source), cap);
  }
}
