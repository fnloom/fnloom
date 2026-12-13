/**
 * A deck's check: its front matter, each slide's id and layout, its Mermaid and widget fences, pictures (hub resources
 * only), raw HTML, words, and whether its content fits the slide. Fullness is measured by Typst laying each slide out
 * with its pictures as boxes of the room they get, so no browser or widget is called; models judge layout poorly, so a
 * slide that is too full says by how much, and what to do.
 */
import { readWidgetFence } from '../../shared/embeds.ts';
import type { Problem } from '../../shared/types.ts';
import { isResourceUri, type CheckDeps } from '../check.ts';
import { parseDoc, walkTree } from '../markdown/parse.ts';
import { DECK_LAYOUTS, SLIDE_ID, parseDeck } from './parse.ts';
import { measureDeck } from './typst.ts';

/** More words than this on one slide is a warning: a slide is read at a glance. */
export const SLIDE_WORDS = 90;

/** Check a deck. */
export async function checkDeck(source: string, deps: CheckDeps): Promise<Problem[]> {
  const deck = parseDeck(source);
  const problems: Problem[] = deck.frontProblems.map((message) => ({ severity: 'error' as const, message, line: 1 }));
  if (deck.slides.every((slide) => slide.markdown === '')) {
    problems.push({ severity: 'error', message: 'The deck has no slides: write each slide\'s Markdown, with a line of only --- between slides.' });
    return problems;
  }
  const seen = new Map<string, number>();
  let rawHtml = 0;
  const mermaid: Array<Promise<Problem[]>> = [];
  for (const slide of deck.slides) {
    const where = `slide ${slide.id}`;
    const at = { line: slide.line, where };
    if (slide.idGiven && !SLIDE_ID.test(slide.id)) {
      problems.push({ severity: 'error', message: `The slide id "${slide.id}" can only have lowercase letters, digits and dashes.`, ...at });
    }
    const before = seen.get(slide.id);
    if (before !== undefined) {
      problems.push({ severity: 'error', message: `Two slides have the id "${slide.id}" (slides ${String(before + 1)} and ${String(slide.index + 1)}): give this one another id.`, ...at });
    }
    seen.set(slide.id, slide.index);
    if (slide.badLayout !== undefined) {
      const directive = slide.directives.find((one) => one.kind === 'layout');
      problems.push({ severity: 'error', message: `"${slide.badLayout}" is not a layout: use one of ${DECK_LAYOUTS.join(', ')}.`, line: directive?.line ?? slide.line, where });
    }
    if (slide.markdown === '' && slide.layout !== 'blank') {
      problems.push({ severity: 'warning', message: `Slide ${String(slide.index + 1)} is empty: write its Markdown, or remove it (a --- line too many makes an empty slide).`, ...at });
    }
    const columns = slide.directives.filter((one) => one.kind === 'column').length;
    if (slide.layout === 'two-column' && columns === 0) {
      problems.push({ severity: 'warning', message: 'This two-column slide has no <!-- column --> line, so everything is in the left column: put one where the right column starts.', ...at });
    } else if (slide.layout !== 'two-column' && columns > 0) {
      problems.push({ severity: 'warning', message: 'A <!-- column --> line only splits a two-column slide: add <!-- layout: two-column --> or remove it.', ...at });
    }
    if (slide.words > SLIDE_WORDS) {
      problems.push({ severity: 'warning', message: `This slide has ${String(slide.words)} words; a slide is read at a glance: keep it under ${String(SLIDE_WORDS)} (move detail to the notes, or split it).`, ...at });
    }
    const doc = parseDoc(slide.body);
    let pictures = 0;
    for (const node of walkTree(doc.tree)) {
      const line = node.position?.start.line;
      const here = line === undefined ? at : { line: slide.bodyLine + line - 1, where };
      if (node.type === 'html') {
        if (!/^<!--\s*column\s*-->$/.test(node.value.trim())) {
          rawHtml += 1;
          if (rawHtml === 1) { problems.push({ severity: 'warning', message: 'Raw HTML is not drawn on slides and is left out of exports: write it as Markdown (only the slide, layout, notes and column comments are read).', ...here }); }
        }
      } else if (node.type === 'image') {
        pictures += 1;
        if (/^https?:\/\//i.test(node.url)) {
          problems.push({ severity: 'error', message: `The picture ${node.url} is on the web: keep it as a hub resource first (hub/resource_import) and use its hub:// uri.`, ...here });
        } else if (!isResourceUri(node.url)) {
          problems.push({ severity: 'error', message: `The picture "${node.url}" is not a resource uri: use a hub resource (hub://…) or a file a system serves (file:///…).`, ...here });
        }
      } else if (node.type === 'code' && node.lang === 'widget') {
        pictures += 1;
        const read = readWidgetFence(node.value);
        if (!read.ok) { problems.push({ severity: 'error', message: read.problem, ...here }); }
      } else if (node.type === 'code' && node.lang === 'mermaid') {
        pictures += 1;
        const start = here.line;
        mermaid.push(deps.mermaid(node.value).then((parsed) => parsed.ok ? [] : [{
          severity: 'error' as const, message: `In the diagram on line ${String(start)}: ${parsed.message}`, where,
          // the fence's own line is the opening ```; the diagram's lines follow it
          line: parsed.line === undefined ? start : start + parsed.line,
        }]));
      }
    }
    if (slide.layout === 'image' && pictures === 0) {
      problems.push({ severity: 'warning', message: 'This image slide has no picture, diagram or widget: add one, or use the content layout.', ...at });
    }
  }
  for (const found of await Promise.all(mermaid)) { problems.push(...found); }
  const measured = await measureDeck(deck.front, deck.slides);
  if ('problem' in measured) {
    problems.push({ severity: 'warning', message: `The slides could not be measured to see whether they fit: ${measured.problem}` });
  } else {
    for (const full of measured.fullness) {
      if (full.height <= full.room + 1) { continue; }
      const slide = deck.slides.find((one) => one.id === full.id);
      const over = Math.round(((full.height - full.room) / full.room) * 100);
      problems.push({
        severity: 'warning', where: `slide ${full.id}`, ...(slide === undefined ? {} : { line: slide.line }),
        message: `Slide "${full.id}" is too full: its content is ${String(over)}% taller than the slide, so the bottom is cut off. Split it into two slides (artifacts/deck_insert_slide), or cut text, bullets or rows.`,
      });
    }
  }
  return problems;
}
