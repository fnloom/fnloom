/**
 * A deck's check: its front matter (and whether its colours read: WCAG's 3:1 for text and accent on the background),
 * each slide's id, layout and own look, its Mermaid and widget fences, pictures (hub resources only, the logo too),
 * markers (columns, panels, table looks), raw HTML, words, and whether its content fits the slide. Fullness is measured by Typst laying each slide out
 * with its pictures as boxes of the room they get, so no browser or widget is called; models judge layout poorly, so a
 * slide that is too full says by how much, and what to do.
 */
import { MIN_CONTRAST, TABLE_LOOKS, contrastOn, isBodyMarker, readSlideBackground, resolveLook, type Fill } from '../../shared/deck-look.ts';
import { readWidgetFence } from '../../shared/embeds.ts';
import type { Problem } from '../../shared/types.ts';
import { isResourceUri, type CheckDeps } from '../check.ts';
import { parseSlide, walkTree } from '../markdown/parse.ts';
import { slideDesign } from './design.ts';
import { COLUMN_LAYOUTS, DECK_LAYOUTS, SLIDE_ID, parseDeck } from './parse.ts';
import { measureDeck } from './typst.ts';

/** More words than this on one slide is a warning: a slide is read at a glance. */
export const SLIDE_WORDS = 90;

/** Warnings when text or the accent reads poorly on a fill (below WCAG's 3:1 for large text and graphics). */
function contrastProblems(text: string, accent: string | undefined, fill: Fill, what: string, line: number): Problem[] {
  const out: Problem[] = [];
  const textRatio = contrastOn(text, fill);
  if (textRatio < MIN_CONTRAST) { out.push({ severity: 'warning', line, message: `The text colour ${text} reads poorly on the background of ${what} (contrast ${textRatio.toFixed(1)}:1, under 3:1): pick a lighter or darker text colour or background.` }); }
  const accentRatio = accent === undefined ? Number.POSITIVE_INFINITY : contrastOn(accent, fill);
  if (accent !== undefined && accentRatio < MIN_CONTRAST) { out.push({ severity: 'warning', line, message: `The accent colour ${accent} (titles, links) reads poorly on the background of ${what} (contrast ${accentRatio.toFixed(1)}:1, under 3:1): pick another accent.` }); }
  return out;
}

/** Check a deck. */
export async function checkDeck(source: string, deps: CheckDeps): Promise<Problem[]> {
  const deck = parseDeck(source);
  const problems: Problem[] = deck.frontProblems.map((message) => ({ severity: 'error' as const, message, line: 1 }));
  if (deck.slides.every((slide) => slide.markdown === '')) {
    problems.push({ severity: 'error', message: 'The deck has no slides: write each slide\'s Markdown, with a line of only --- between slides.' });
    return problems;
  }
  const look = resolveLook(deck.front);
  problems.push(...contrastProblems(look.text, look.accent, look.fill, 'the deck', 1));
  const titleRatio = look.title === undefined ? Number.POSITIVE_INFINITY : contrastOn(look.title, look.fill);
  if (look.title !== undefined && titleRatio < MIN_CONTRAST) { problems.push({ severity: 'warning', line: 1, message: `The title colour ${look.title} reads poorly on the background of the deck (contrast ${titleRatio.toFixed(1)}:1, under 3:1), so titles are drawn in the text colour: pick another titleColor or remove it.` }); }
  if (deck.front.logo !== undefined && !isResourceUri(deck.front.logo)) {
    problems.push({ severity: 'error', line: 1, message: `The logo "${deck.front.logo}" is not a resource uri: keep it as a hub resource first (hub/resource_import) and use its hub:// uri.` });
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
    for (const bad of slide.styleProblems) { problems.push({ severity: 'error', message: bad.message, line: bad.line, where }); }
    const columns = slide.directives.filter((one) => one.kind === 'column').length;
    const wanted = COLUMN_LAYOUTS[slide.layout];
    if (wanted !== undefined && columns < wanted - 1) {
      problems.push({ severity: 'warning', message: `This ${slide.layout} slide has ${String(columns + 1)} column${columns === 0 ? '' : 's'} of ${String(wanted)}: put a <!-- column --> line where each next column starts.`, ...at });
    } else if (wanted === undefined && columns > 0) {
      problems.push({ severity: 'warning', message: 'A <!-- column --> line only splits a two-column, three-column or comparison slide: set one of those layouts or remove it.', ...at });
    }
    const background = slide.style.background === undefined ? undefined : readSlideBackground(slide.style.background);
    if (background !== undefined && 'picture' in background && !isResourceUri(background.picture)) {
      problems.push({ severity: 'error', message: `The background picture "${background.picture}" is not a resource uri: use a hub resource (hub://…).`, ...at });
    }
    const design = slideDesign(slide, parseSlide(slide.markdown));
    // over a picture its colours decide, and they aren't known here
    const pictured = design.backdrop !== undefined || (background !== undefined && 'picture' in background);
    if (!pictured && (slide.style.color !== undefined || (background !== undefined && 'fill' in background))) {
      const fill = background !== undefined && 'fill' in background ? background.fill : look.fill;
      const text = slide.style.color ?? (contrastOn(look.text, fill) >= MIN_CONTRAST ? look.text : undefined);
      if (text !== undefined) { problems.push(...contrastProblems(text, undefined, fill, `slide ${slide.id}`, slide.line)); }
    }
    if (slide.layout === 'big-number' && !/^\s*#/.test(slide.markdown)) {
      problems.push({ severity: 'warning', message: 'A big-number slide shows its first heading as the number (# 42%): start it with one.', ...at });
    }
    if (design.unused > 0) {
      problems.push({ severity: 'warning', message: `A slide draws one full-bleed picture (![bg](…)) and one side picture (![bg right](…)); ${String(design.unused)} more are left out.`, ...at });
    }
    if (slide.words > SLIDE_WORDS) {
      problems.push({ severity: 'warning', message: `This slide has ${String(slide.words)} words; a slide is read at a glance: keep it under ${String(SLIDE_WORDS)} (move detail to the notes, or split it).`, ...at });
    }
    const doc = parseSlide(slide.body);
    let pictures = 0;
    for (const node of walkTree(doc.tree)) {
      const line = node.position?.start.line;
      const here = line === undefined ? at : { line: slide.bodyLine + line - 1, where };
      if (node.type === 'html') {
        const tableLook = /^<!--\s*table\s*:\s*([\w-]*)\s*-->$/i.exec(node.value.trim())?.[1];
        if (tableLook !== undefined && !TABLE_LOOKS.some((one) => one === tableLook.toLowerCase())) {
          problems.push({ severity: 'warning', message: `"${tableLook}" is not a table look: use ${TABLE_LOOKS.join(', ')}.`, ...here });
        } else if (!isBodyMarker(node.value)) {
          rawHtml += 1;
          if (rawHtml === 1) { problems.push({ severity: 'warning', message: 'Raw HTML is not drawn on slides and is left out of exports: write it as Markdown (only the slide, layout, notes, background, dim, color, align, column, box and table comments are read).', ...here }); }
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
