/**
 * Changing a deck by slide id: read, replace, insert, move and remove a slide, its notes and its own look, and the
 * deck's look and brand. Every op first gives each slide its id (`normalizeDeck`), then changes only the text it must,
 * so the rest of the source stays as it was. A slide's new text is written as directives (id, layout unless
 * `content`, background, dim, color, align, notes) and its Markdown.
 * A failure says exactly what to do instead (an unknown id lists the ids there are).
 */
import { isMap, parseDocument } from 'yaml';
import { LOGO_CORNERS, SLIDE_ALIGNS, hexColor, readFill, readSlideBackground } from '../../shared/deck-look.ts';
import {
  DECK_FONTS, DECK_LAYOUTS, DECK_SCALES, DECK_SIZES, DECK_THEMES, SLIDE_ID, directivesOf, normalizeDeck, parseDeck, slugOf, splitDeck, styleOf, tidy,
  type DeckLayout, type Slide, type SlideStyle,
} from './parse.ts';

/** An op's answer: the new source, or what went wrong. */
export type DeckEdit<T extends object = object> = ({ ok: true; source: string } & T) | { ok: false; problem: string };

/** What a slide is made of when written. */
export interface SlideParts {
  readonly markdown?: string | undefined;
  /** One of DECK_LAYOUTS; anything else is refused with the list. */
  readonly layout?: string | undefined;
  readonly notes?: string | undefined;
  /** The slide's own background (a colour, gradient:#a,#b or a picture's resource uri); null removes it. */
  readonly background?: string | null | undefined;
  /** How much a picture background is darkened (0 to 0.9); null removes it. */
  readonly dim?: number | null | undefined;
  /** The slide's text colour; null removes it. */
  readonly color?: string | null | undefined;
  /** left or center; null removes it. */
  readonly align?: string | null | undefined;
}

/** Why an id names no slide: the ids there are. */
function unknown(id: string, slides: readonly Slide[]): string {
  const ids = slides.map((slide) => slide.id);
  return `There is no slide "${id}". The slides are: ${ids.slice(0, 40).join(', ')}${ids.length > 40 ? ', …' : ''} (artifacts/deck_outline lists them).`;
}

/** The slide with an id. */
function find(slides: readonly Slide[], id: string): Slide | undefined {
  const wanted = id.trim();
  return slides.find((slide) => slide.id === wanted);
}

/** Notes made safe inside a comment. */
function safeNotes(notes: string): string {
  return notes.trim().replace(/-->/g, '- ->');
}

/**
 * Read a slide's new Markdown: one slide only (no `---` line), its own layout and notes directives taken out (args win),
 * a slide directive dropped (ids don't change).
 */
function readNew(markdown: string): { body: string; layout?: string; notes?: string; style: SlideStyle } | { problem: string } {
  const split = splitDeck(`\n${markdown}`);
  if (split.parts.length > 1) { return { problem: 'The markdown is more than one slide: it has a line that is only ---. Give one slide at a time (artifacts/deck_insert_slide for each new one).' }; }
  const directives = directivesOf(markdown);
  const layout = directives.find((one) => one.kind === 'layout')?.value.trim();
  const notes = directives.filter((one) => one.kind === 'notes').map((one) => one.value.trim()).join('\n\n');
  const styled = styleOf(directives);
  const bad = styled.problems[0];
  if (bad !== undefined) { return { problem: bad.message }; }
  let body = markdown;
  for (const one of [...directives].filter((d) => d.kind !== 'column').sort((a, b) => b.start - a.start)) { body = body.slice(0, one.start) + body.slice(one.end); }
  return { body: tidy(body), ...(layout === undefined ? {} : { layout }), ...(notes === '' ? {} : { notes }), style: styled.style };
}

/** A layout name, or why it isn't one. */
function layoutOf(text: string | undefined): DeckLayout | { problem: string } | undefined {
  if (text === undefined) { return undefined; }
  const found = DECK_LAYOUTS.find((one) => one === text.trim());
  return found ?? { problem: `"${text}" is not a layout: use one of ${DECK_LAYOUTS.join(', ')}.` };
}

/** A slide's text as written: its directives, a blank line, its Markdown, and its notes. Ends with a line break. */
export function slideText(id: string, layout: DeckLayout, markdown: string, notes: string, style: SlideStyle = {}): string {
  const lines = [
    `<!-- slide: ${id} -->`, ...(layout === 'content' ? [] : [`<!-- layout: ${layout} -->`]),
    ...(style.background === undefined ? [] : [`<!-- background: ${style.background} -->`]), ...(style.dim === undefined ? [] : [`<!-- dim: ${String(style.dim)} -->`]),
    ...(style.color === undefined ? [] : [`<!-- color: ${style.color} -->`]), ...(style.align === undefined ? [] : [`<!-- align: ${style.align} -->`]),
    '',
  ];
  const body = tidy(markdown);
  if (body !== '') { lines.push(body); }
  if (notes.trim() !== '') { lines.push('', `<!-- notes: ${safeNotes(notes)} -->`); }
  return `${lines.join('\n')}\n`;
}

/** A slide's look from args over what its Markdown and the slide had: null removes, undefined keeps. */
function styleFrom(parts: SlideParts, fromText: SlideStyle, was: SlideStyle): SlideStyle | { problem: string } {
  let style: SlideStyle = { ...was, ...fromText };
  const set = <K extends keyof SlideStyle>(key: K, value: SlideStyle[K] | null | undefined) => {
    if (value === undefined) { return; }
    const { [key]: _gone, ...rest } = style;
    style = value === null ? rest : { ...rest, [key]: value };
  };
  if (parts.background !== undefined && parts.background !== null && readSlideBackground(parts.background) === undefined) {
    return { problem: `"${parts.background}" is not a background: use a colour (#0f172a), a gradient (gradient:#0f172a,#1e3a8a) or a picture's resource uri (hub://…).` };
  }
  set('background', parts.background === null ? null : parts.background?.trim());
  if (parts.dim !== undefined && parts.dim !== null && (parts.dim < 0 || parts.dim > 0.9)) { return { problem: 'dim is from 0 (none) to 0.9 (nearly black).' }; }
  set('dim', parts.dim);
  const color = parts.color === undefined || parts.color === null ? parts.color : hexColor(parts.color);
  if (parts.color !== undefined && parts.color !== null && color === undefined) { return { problem: `"${parts.color}" is not a colour: use #rrggbb (#ffffff).` }; }
  set('color', color);
  const align = parts.align === undefined || parts.align === null ? parts.align : SLIDE_ALIGNS.find((one) => one === parts.align?.trim());
  if (parts.align !== undefined && parts.align !== null && align === undefined) { return { problem: `"${parts.align}" is not an alignment: use left or center.` }; }
  set('align', align);
  return style;
}

/** The new slide's parts, from args and what its Markdown says, over what it was. */
function partsOf(parts: SlideParts, was?: Slide): { layout: DeckLayout; markdown: string; notes: string; style: SlideStyle } | { problem: string } {
  let markdown = was?.markdown ?? '';
  let fromText: { layout?: string; notes?: string; style?: SlideStyle } = {};
  if (parts.markdown !== undefined) {
    const read = readNew(parts.markdown);
    if ('problem' in read) { return read; }
    markdown = read.body;
    fromText = read;
  }
  const layout = layoutOf(parts.layout ?? fromText.layout);
  if (layout !== undefined && typeof layout !== 'string') { return layout; }
  const style = styleFrom(parts, fromText.style ?? {}, was?.style ?? {});
  if ('problem' in style) { return style; }
  return { layout: layout ?? was?.layout ?? 'content', markdown, notes: parts.notes ?? fromText.notes ?? was?.notes ?? '', style };
}

/** One slide's id, layout, notes and Markdown. */
export function readSlide(source: string, id: string): { ok: true; slide: Slide; index: number; count: number } | { ok: false; problem: string } {
  const deck = parseDeck(source);
  const slide = find(deck.slides, id);
  if (slide === undefined) { return { ok: false, problem: unknown(id, deck.slides) }; }
  return { ok: true, slide, index: slide.index + 1, count: deck.slides.length };
}

/** Replace a slide's Markdown, layout or notes (what isn't given stays). */
export function replaceSlide(source: string, id: string, parts: SlideParts): DeckEdit {
  const normal = normalizeDeck(source);
  const deck = parseDeck(normal);
  const slide = find(deck.slides, id);
  if (slide === undefined) { return { ok: false, problem: unknown(id, deck.slides) }; }
  const next = partsOf(parts, slide);
  if ('problem' in next) { return { ok: false, problem: next.problem }; }
  const lead = slide.start === 0 ? '' : '\n';
  const text = `${lead}${slideText(slide.id, next.layout, next.markdown, next.notes, next.style)}`;
  return { ok: true, source: normal.slice(0, slide.start) + text + normal.slice(slide.end) };
}

/** Set a slide's speaker notes (empty removes them). */
export function setSlideNotes(source: string, id: string, notes: string): DeckEdit {
  return replaceSlide(source, id, { notes });
}

/** Where text goes after a slide (or at the start or end): the offset and what goes there. */
function insertAt(source: string, slides: readonly Slide[], after: string, text: string): { at: number; text: string } | { problem: string } {
  const split = splitDeck(source);
  const where = after.trim();
  if (where === 'start') {
    const first = slides[0];
    const at = first === undefined ? split.frontEnd : first.start;
    const lead = at === 0 ? text.replace(/^\n/, '') : text;
    return { at, text: `${lead}---\n` };
  }
  const anchor = where === 'end' ? slides.at(-1) : find(slides, where);
  if (anchor === undefined) { return { problem: `"${after}" is not start, end or a slide id. ${unknown(after, slides)}` }; }
  if (anchor.end === source.length) {
    return { at: anchor.end, text: `${source.endsWith('\n') || source === '' ? '' : '\n'}---\n${text}` };
  }
  return { at: anchor.end, text: `---\n${text}` };
}

/** Insert a new slide at the start, the end or after a slide; gives its id. */
export function insertSlide(source: string, after: string, parts: SlideParts & { id?: string | undefined }): DeckEdit<{ id: string }> {
  const normal = normalizeDeck(source);
  const deck = parseDeck(normal);
  const next = partsOf(parts);
  if ('problem' in next) { return { ok: false, problem: next.problem }; }
  const taken = new Set(deck.slides.map((slide) => slide.id));
  let id = parts.id?.trim();
  if (id !== undefined) {
    if (!SLIDE_ID.test(id)) { return { ok: false, problem: `"${id}" can't be a slide id: use lowercase letters, digits and dashes (like "q3-results").` }; }
    if (taken.has(id)) { return { ok: false, problem: `There is already a slide "${id}": pick another id, or leave it out for one made from the title.` }; }
  } else {
    const title = parseDeck(`<!-- slide: x -->\n${next.markdown}`).slides[0]?.title ?? '';
    const base = slugOf(title) || `s${String(deck.slides.length + 1)}`;
    id = base;
    for (let n = 2; taken.has(id); n += 1) { id = `${base}-${String(n)}`; }
  }
  // a deck that is only an empty slide gets the new one in its place
  const only = deck.slides.length === 1 ? deck.slides[0] : undefined;
  if (only !== undefined && only.markdown === '' && only.notes === '') {
    const lead = only.start === 0 ? '' : '\n';
    return { ok: true, id, source: normal.slice(0, only.start) + lead + slideText(id, next.layout, next.markdown, next.notes, next.style) + normal.slice(only.end) };
  }
  const place = insertAt(normal, deck.slides, after, `\n${slideText(id, next.layout, next.markdown, next.notes, next.style)}`);
  if ('problem' in place) { return { ok: false, problem: place.problem }; }
  return { ok: true, id, source: normal.slice(0, place.at) + place.text + normal.slice(place.at) };
}

/** The source without one slide (and one separator next to it). */
function without(source: string, slide: Slide): string {
  const split = splitDeck(source);
  const after = split.seps[slide.index];
  if (after !== undefined) { return source.slice(0, slide.start) + source.slice(after.end); }
  const before = split.seps[slide.index - 1];
  return before === undefined ? source.slice(0, slide.start) + source.slice(slide.end) : source.slice(0, before.start) + source.slice(slide.end);
}

/** Remove a slide (a deck keeps at least one). */
export function removeSlide(source: string, id: string): DeckEdit {
  const normal = normalizeDeck(source);
  const deck = parseDeck(normal);
  const slide = find(deck.slides, id);
  if (slide === undefined) { return { ok: false, problem: unknown(id, deck.slides) }; }
  if (deck.slides.length === 1) { return { ok: false, problem: 'A deck keeps at least one slide: replace this one instead (artifacts/deck_replace_slide).' }; }
  return { ok: true, source: without(normal, slide) };
}

/** Move a slide to the start, the end or after another slide. */
export function moveSlide(source: string, id: string, after: string): DeckEdit {
  const normal = normalizeDeck(source);
  const deck = parseDeck(normal);
  const slide = find(deck.slides, id);
  if (slide === undefined) { return { ok: false, problem: unknown(id, deck.slides) }; }
  if (after.trim() === slide.id) { return { ok: false, problem: `A slide can't go after itself: give another slide's id, start or end.` }; }
  const where = after.trim();
  if (where !== 'start' && where !== 'end' && find(deck.slides, where) === undefined) { return { ok: false, problem: `"${after}" is not start, end or a slide id. ${unknown(after, deck.slides)}` }; }
  let text = normal.slice(slide.start, slide.end);
  if (!text.endsWith('\n')) { text = `${text}\n`; }
  if (!text.startsWith('\n')) { text = `\n${text}`; }
  const rest = without(normal, slide);
  const place = insertAt(rest, parseDeck(rest).slides, where, text);
  if ('problem' in place) { return { ok: false, problem: place.problem }; }
  return { ok: true, source: rest.slice(0, place.at) + place.text + rest.slice(place.at) };
}

/** What deck_style sets: the title, theme and size, and the look over the theme (null removes a key). */
export interface DeckStyle {
  readonly title?: string | undefined;
  readonly theme?: string | undefined;
  readonly size?: string | undefined;
  readonly accent?: string | null | undefined;
  readonly background?: string | null | undefined;
  readonly text?: string | null | undefined;
  readonly font?: string | null | undefined;
  readonly headingFont?: string | null | undefined;
  readonly scale?: string | null | undefined;
}

/** What deck_brand sets: the footer, slide numbers and logo on every slide (null removes a key). */
export interface DeckBrand {
  readonly footer?: string | null | undefined;
  readonly numbers?: boolean | undefined;
  readonly logo?: string | null | undefined;
  readonly logoAt?: string | undefined;
  readonly skipTitle?: boolean | undefined;
}

/** Set front matter keys (made when there is none; other keys kept): a value sets, null deletes, undefined leaves. */
function setFront(source: string, values: Record<string, string | boolean | null | undefined>): DeckEdit {
  const split = splitDeck(source);
  const doc = parseDocument(split.yaml ?? '');
  if (doc.errors.length > 0) { return { ok: false, problem: `The front matter is not valid YAML (${doc.errors[0]?.message.split('\n')[0] ?? ''}): fix it with artifacts/edit first.` }; }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) { continue; }
    if (value === null) { doc.delete(key); } else { doc.set(key, typeof value === 'string' ? value.trim() : value); }
  }
  let yaml = doc.contents === null || (isMap(doc.contents) && doc.contents.items.length === 0) ? '' : doc.toString();
  if (yaml !== '' && !yaml.endsWith('\n')) { yaml = `${yaml}\n`; }
  if (split.yaml === undefined) { return { ok: true, source: `---\n${yaml}---\n\n${source.replace(/^\n+/, '')}` }; }
  return { ok: true, source: source.slice(0, split.yamlStart) + yaml + source.slice(split.yamlEnd) };
}

/** Whether a value is one of some names (or not given). */
function isOneOf(value: string | null | undefined, names: readonly string[]): boolean {
  return value === undefined || value === null || names.includes(value);
}

/**
 * Set the deck's title, theme, size and look over the theme (accent, background, text colour, fonts, scale) in its
 * front matter; other keys are kept. A text colour that reads poorly on the background is refused with the contrast.
 */
export function setDeckStyle(source: string, style: DeckStyle): DeckEdit {
  if (!isOneOf(style.theme, DECK_THEMES)) { return { ok: false, problem: `"${style.theme ?? ''}" is not a theme: use ${DECK_THEMES.join(', ')}.` }; }
  if (!isOneOf(style.size, DECK_SIZES)) { return { ok: false, problem: `"${style.size ?? ''}" is not a size: use 16:9 or 4:3.` }; }
  for (const key of ['accent', 'text'] as const) {
    const value = style[key];
    if (value !== undefined && value !== null && hexColor(value) === undefined) { return { ok: false, problem: `"${value}" is not a colour for ${key}: use #rrggbb (#1d4ed8).` }; }
  }
  if (style.background !== undefined && style.background !== null && readFill(style.background) === undefined) {
    return { ok: false, problem: `"${style.background}" is not a background: use a colour (#0f172a) or a gradient (gradient:#0f172a,#1e3a8a).` };
  }
  for (const key of ['font', 'headingFont'] as const) {
    if (!isOneOf(style[key], DECK_FONTS)) { return { ok: false, problem: `"${style[key] ?? ''}" is not a font: use ${DECK_FONTS.join(', ')}.` }; }
  }
  if (!isOneOf(style.scale, DECK_SCALES)) { return { ok: false, problem: `"${style.scale ?? ''}" is not a scale: use ${DECK_SCALES.join(', ')}.` }; }
  const color = (value: string | null | undefined) => (value === undefined || value === null ? value : hexColor(value));
  return setFront(source, {
    title: style.title, theme: style.theme, size: style.size, accent: color(style.accent), background: style.background, text: color(style.text),
    font: style.font, headingFont: style.headingFont, scale: style.scale,
  });
}

/** Set the deck's brand: a footer, slide numbers on or off and a logo in a corner, on every slide (or all but title slides). */
export function setDeckBrand(source: string, brand: DeckBrand): DeckEdit {
  if (brand.logo !== undefined && brand.logo !== null && readSlideBackground(brand.logo) === undefined) {
    return { ok: false, problem: `"${brand.logo}" is not a resource uri: keep the logo as a hub resource first (hub/resource_import) and give its hub:// uri.` };
  }
  if (!isOneOf(brand.logoAt, LOGO_CORNERS)) { return { ok: false, problem: `"${brand.logoAt ?? ''}" is not a corner: use ${LOGO_CORNERS.join(', ')}.` }; }
  return setFront(source, { footer: brand.footer, numbers: brand.numbers, logo: brand.logo, logoAt: brand.logoAt, skipTitle: brand.skipTitle });
}

