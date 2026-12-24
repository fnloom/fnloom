/**
 * A deck's look, read the same way on the server (Typst, PowerPoint, HTML) and in the browser (the slide view): the
 * named themes, the fonts a deck may pick, colours (custom accent, background (a colour or a two-stop gradient) and
 * text over a theme, with the shades every renderer derives from them), contrast as WCAG measures it, and the small
 * dialect slides add to Markdown: picture placement in a picture's alt text (`![bg right:40%](…)`, `![w:400](…)`),
 * a slide's own background, dimming, text colour and alignment, callouts (`> [!note]`), filled panels
 * (`<!-- box: accent -->` … `<!-- /box -->`) and table looks (`<!-- table: striped -->`).
 */

/** The looks a deck may have. */
export const DECK_THEMES = ['light', 'dark', 'classic', 'midnight', 'paper', 'bold', 'ocean', 'forest'] as const;
export type DeckTheme = (typeof DECK_THEMES)[number];
/** The fonts a deck may pick for its text and its headings. */
export const DECK_FONTS = ['sans', 'serif', 'mono', 'rounded', 'condensed'] as const;
export type DeckFont = (typeof DECK_FONTS)[number];
/** How large a deck's text is. */
export const DECK_SCALES = ['small', 'normal', 'large'] as const;
export type DeckScale = (typeof DECK_SCALES)[number];
/** Where a deck's logo sits. */
export const LOGO_CORNERS = ['top-right', 'top-left', 'bottom-right', 'bottom-left'] as const;
export type LogoCorner = (typeof LOGO_CORNERS)[number];
/** The callouts a slide may hold (`> [!note]`): GFM's alert kinds. */
export const CALLOUTS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type CalloutKind = (typeof CALLOUTS)[number];

/** A callout marker's kind (any case), else a note. */
export function calloutKind(text: string | undefined): CalloutKind {
  const lower = text?.toLowerCase();
  return CALLOUTS.find((one) => one === lower) ?? 'note';
}
/** The looks a table on a slide may have (`<!-- table: striped -->`). */
export const TABLE_LOOKS = ['striped', 'minimal', 'grid', 'accent-header'] as const;
export type TableLook = (typeof TABLE_LOOKS)[number];
/** The named tones of a filled panel (`<!-- box: accent -->`); a #rrggbb colour is one too. */
export const BOX_TONES = ['accent', 'soft', 'muted'] as const;
/** How text on a slide lines up. */
export const SLIDE_ALIGNS = ['left', 'center'] as const;
export type SlideAlign = (typeof SLIDE_ALIGNS)[number];

/** The font families behind a deck font (`book` is the classic theme's own, not one a deck picks by name). */
export type FontKey = DeckFont | 'book';
const FONT_KEYS: readonly FontKey[] = [...DECK_FONTS, 'book'];

/** A font family as each renderer names it: Typst (bundled), PowerPoint (by name), CSS (with stand-ins). */
export interface FontFace {
  /** The family's own name (an HTML file embeds the bundled ones under it). */
  readonly name: string;
  /** Typst's name: it reads a width (Condensed) as the font's stretch, not its family. */
  readonly typst: string;
  /** PowerPoint's: one every Office has, on Windows and Mac alike. */
  readonly ppt: string;
  /** PowerPoint's for a big number, where `ppt` has old-style digits (Georgia's go below the line, unlike the deck's). */
  readonly pptNumber?: string;
  readonly css: string;
}

/**
 * The fonts. Typst draws with the bundled files (Inter, Lora, Nunito, Barlow Condensed) and its own (Libertinus Serif,
 * DejaVu Sans Mono), so PDF and PNG look the same everywhere; an HTML file embeds the ones it uses; a PowerPoint
 * file holds no fonts, so it names the nearest one Office has; the app's slide view uses them when the device has them.
 */
export const FONT_FACES: Readonly<Record<FontKey, FontFace>> = {
  sans: { name: 'Inter', typst: 'Inter', ppt: 'Arial', css: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  serif: { name: 'Lora', typst: 'Lora', ppt: 'Georgia', pptNumber: 'Times New Roman', css: 'Lora, Georgia, "Times New Roman", serif' },
  mono: { name: 'DejaVu Sans Mono', typst: 'DejaVu Sans Mono', ppt: 'Consolas', css: '"DejaVu Sans Mono", ui-monospace, Consolas, Menlo, monospace' },
  rounded: { name: 'Nunito', typst: 'Nunito', ppt: 'Trebuchet MS', css: 'Nunito, ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", "Varela Round", system-ui, sans-serif' },
  condensed: { name: 'Barlow Condensed', typst: 'Barlow', ppt: 'Arial Narrow', css: '"Barlow Condensed", "Roboto Condensed", "Arial Narrow", "Helvetica Neue", sans-serif' },
  book: { name: 'Libertinus Serif', typst: 'Libertinus Serif', ppt: 'Georgia', pptNumber: 'Times New Roman', css: 'Georgia, "Libertinus Serif", serif' },
};

/** The name of a deck's font scheme in PowerPoint: it says which of our fonts its headings and text are, so the file read back has them again. */
export function pptFontScheme(heading: FontFace, body: FontFace): string {
  const key = (face: FontFace) => FONT_KEYS.find((one) => FONT_FACES[one].name === face.name) ?? 'sans';
  return `Deck (${key(heading)}, ${key(body)})`;
}

/** Which of our fonts a font scheme's name says its headings and text are; undefined for a scheme that isn't ours. */
export function readPptFontScheme(name: string | undefined): { readonly heading: FontFace; readonly body: FontFace } | undefined {
  const said = /^Deck \((\w+), (\w+)\)$/.exec(name ?? '');
  const face = (key: string | undefined) => { const found = FONT_KEYS.find((one) => one === key); return found === undefined ? undefined : FONT_FACES[found]; };
  const heading = face(said?.[1]);
  const body = face(said?.[2]);
  return heading === undefined || body === undefined ? undefined : { heading, body };
}

/** A named theme: its colours and fonts. */
export interface ThemePreset {
  /** A #rrggbb colour or `gradient:#a,#b`. */
  readonly background: string;
  readonly text: string;
  readonly accent: string;
  readonly font: FontKey;
  readonly heading: FontKey;
}

/** The named themes. */
export const THEME_PRESETS: Readonly<Record<DeckTheme, ThemePreset>> = {
  light: { background: '#ffffff', text: '#1f2328', accent: '#4f46e5', font: 'sans', heading: 'sans' },
  dark: { background: '#0f172a', text: '#e2e8f0', accent: '#a5b4fc', font: 'sans', heading: 'sans' },
  classic: { background: '#fbfaf7', text: '#222222', accent: '#8b1e1e', font: 'book', heading: 'book' },
  midnight: { background: 'gradient:#0b1026,#1e1b4b', text: '#e8ecf8', accent: '#fbbf24', font: 'sans', heading: 'sans' },
  paper: { background: '#f6f1e7', text: '#2d2a26', accent: '#b4532a', font: 'serif', heading: 'serif' },
  bold: { background: '#111111', text: '#ffffff', accent: '#ff5a5f', font: 'sans', heading: 'condensed' },
  ocean: { background: 'gradient:#0b3a5b,#0e7490', text: '#f0f9ff', accent: '#67e8f9', font: 'sans', heading: 'rounded' },
  forest: { background: '#f3f6f0', text: '#1f2d1f', accent: '#2f7d4f', font: 'sans', heading: 'serif' },
};

/** The text size each scale multiplies by. */
export const SCALE_FACTORS: Readonly<Record<DeckScale, number>> = { small: 0.88, normal: 1, large: 1.14 };

/** A background paint: one colour, or a linear gradient from the top left to the bottom right. */
export type Fill = { readonly kind: 'solid'; readonly color: string } | { readonly kind: 'gradient'; readonly from: string; readonly to: string };

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** A #rgb or #rrggbb colour as #rrggbb (lowercase), or undefined when it isn't one. */
export function hexColor(text: string | undefined): string | undefined {
  const value = text?.trim();
  if (value === undefined || !HEX.test(value)) { return undefined; }
  const digits = value.slice(1).toLowerCase();
  return digits.length === 3 ? `#${digits.split('').map((d) => d + d).join('')}` : `#${digits}`;
}

/** A fill from its text: a colour or `gradient:#a,#b`; undefined when it is neither. */
export function readFill(text: string | undefined): Fill | undefined {
  const value = text?.trim() ?? '';
  const gradient = /^gradient\s*:\s*([^,\s]+)\s*,\s*([^,\s]+)\s*$/i.exec(value);
  if (gradient !== null) {
    const from = hexColor(gradient[1]);
    const to = hexColor(gradient[2]);
    return from === undefined || to === undefined ? undefined : { kind: 'gradient', from, to };
  }
  const color = hexColor(value);
  return color === undefined ? undefined : { kind: 'solid', color };
}

/** A fill as its text. */
export function fillText(fill: Fill): string {
  return fill.kind === 'solid' ? fill.color : `gradient:${fill.from},${fill.to}`;
}

function channels(hex: string): [number, number, number] {
  const value = hexColor(hex) ?? '#000000';
  return [Number.parseInt(value.slice(1, 3), 16), Number.parseInt(value.slice(3, 5), 16), Number.parseInt(value.slice(5, 7), 16)];
}

function toHex(values: readonly number[]): string {
  return `#${values.map((value) => Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, '0')).join('')}`;
}

/** `a` mixed toward `b` by `t` (0 is a, 1 is b). */
export function mix(a: string, b: string, t: number): string {
  const x = channels(a);
  const y = channels(b);
  return toHex(x.map((value, index) => value + ((y[index] ?? 0) - value) * t));
}

/** A colour's relative luminance (WCAG). */
export function luminance(hex: string): number {
  const linear = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = channels(hex);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The contrast ratio of two colours (WCAG: 1 to 21). */
export function contrast(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** The colours a fill shows (both stops of a gradient). */
export function fillColors(fill: Fill): string[] {
  return fill.kind === 'solid' ? [fill.color] : [fill.from, fill.to];
}

/** The lowest contrast of a colour against a fill (a gradient's worse stop). */
export function contrastOn(color: string, fill: Fill): number {
  return Math.min(...fillColors(fill).map((one) => contrast(color, one)));
}

/** White or near-black, whichever reads better on a colour. */
export function textOn(color: string): string {
  return contrast('#ffffff', color) >= contrast('#111111', color) ? '#ffffff' : '#111111';
}

/** The middle colour of a fill, which shades are mixed from. */
export function baseOf(fill: Fill): string {
  return fill.kind === 'solid' ? fill.color : mix(fill.from, fill.to, 0.5);
}

/** What a deck's front matter sets of its look. */
export interface LookInput {
  readonly theme: DeckTheme;
  readonly accent?: string | undefined;
  readonly background?: string | undefined;
  readonly text?: string | undefined;
  /** The slides' titles, when they aren't in the accent. */
  readonly titleColor?: string | undefined;
  readonly font?: DeckFont | undefined;
  readonly headingFont?: DeckFont | undefined;
  readonly scale?: DeckScale | undefined;
}

/** A deck's look worked out: every colour renderers use, its fonts and its text scale. */
export interface Look {
  readonly fill: Fill;
  /** The background's middle colour. */
  readonly base: string;
  readonly text: string;
  /** Secondary text (subtitles, captions, numbers). */
  readonly dim: string;
  readonly accent: string;
  /** The slides' titles, when the deck gives them a colour that isn't the accent (see `titleOn`). */
  readonly title?: string | undefined;
  /** Text on the accent colour. */
  readonly onAccent: string;
  /** Code blocks, table headers, muted panels. */
  readonly code: string;
  /** Lines and borders. */
  readonly rule: string;
  /** Every other row of a striped table. */
  readonly stripe: string;
  readonly font: FontFace;
  readonly heading: FontFace;
  readonly fontKey: FontKey;
  readonly headingKey: FontKey;
  readonly scale: number;
  /** Whether the background is dark (dark colour scheme). */
  readonly dark: boolean;
}

/** A deck's look from its theme and the colours, fonts and scale over it. */
export function resolveLook(input: LookInput): Look {
  const preset = THEME_PRESETS[input.theme];
  const fill = readFill(input.background) ?? readFill(preset.background) ?? { kind: 'solid', color: '#ffffff' };
  const base = baseOf(fill);
  const text = hexColor(input.text) ?? preset.text;
  const accent = hexColor(input.accent) ?? preset.accent;
  const title = hexColor(input.titleColor);
  const fontKey: FontKey = input.font ?? preset.font;
  const headingKey: FontKey = input.headingFont ?? (input.font !== undefined && preset.heading === preset.font ? input.font : preset.heading);
  return {
    fill, base, text, accent, ...(title === undefined ? {} : { title }), onAccent: textOn(accent),
    dim: mix(text, base, 0.35), code: mix(base, text, 0.08), rule: mix(base, text, 0.22), stripe: mix(base, text, 0.05),
    font: FONT_FACES[fontKey], heading: FONT_FACES[headingKey], fontKey, headingKey,
    scale: SCALE_FACTORS[input.scale ?? 'normal'], dark: luminance(base) < 0.2,
  };
}

/** The look of one slide: its own background and text colour over the deck's. */
export function slideLook(look: Look, style: { readonly fill?: Fill | undefined; readonly color?: string | undefined }): Look {
  if (style.fill === undefined && style.color === undefined) { return look; }
  const fill = style.fill ?? look.fill;
  const base = baseOf(fill);
  const text = style.color ?? (style.fill === undefined ? look.text : contrastOn(look.text, fill) >= 3 ? look.text : textOn(base));
  // a slide's own text colour is its title's too
  const title = look.title === undefined ? undefined : style.color ?? look.title;
  return { ...look, fill, base, text, title, dim: mix(text, base, 0.35), code: mix(base, text, 0.08), rule: mix(base, text, 0.22), stripe: mix(base, text, 0.05), dark: luminance(base) < 0.2 };
}

/** The colour of a slide's title: the slide's own text colour, else the deck's title colour where it reads, else the accent. */
export function titleOn(look: Look, own: string | undefined): string {
  if (own !== undefined) { return look.text; }
  if (look.title === undefined) { return look.accent; }
  return contrastOn(look.title, look.fill) >= MIN_CONTRAST ? look.title : look.text;
}

/** The lowest contrast WCAG asks of large text and graphics. */
export const MIN_CONTRAST = 3;

/** A callout's colour and label. */
export const CALLOUT_LOOKS: Readonly<Record<CalloutKind, { color: string; label: string }>> = {
  note: { color: '#2563eb', label: 'Note' },
  tip: { color: '#16a34a', label: 'Tip' },
  important: { color: '#7c3aed', label: 'Important' },
  warning: { color: '#d97706', label: 'Warning' },
  caution: { color: '#dc2626', label: 'Caution' },
};

/** A callout's colours on a look: its border and label colour (readable there) and its tinted fill. */
export function calloutColors(kind: CalloutKind, look: Look): { color: string; fill: string; label: string } {
  const own = CALLOUT_LOOKS[kind].color;
  const color = contrast(own, look.base) >= MIN_CONTRAST ? own : mix(own, look.text, 0.45);
  return { color, fill: mix(look.base, own, look.dark ? 0.2 : 0.1), label: CALLOUT_LOOKS[kind].label };
}

/** A panel's fill and text colour for a tone: accent (solid), soft (tinted accent), muted, or a #rrggbb colour. */
export function boxColors(tone: string, look: Look): { fill: string; text: string } {
  if (tone === 'accent') { return { fill: look.accent, text: look.onAccent }; }
  if (tone === 'soft') { return { fill: mix(look.base, look.accent, look.dark ? 0.22 : 0.12), text: look.text }; }
  const own = hexColor(tone);
  if (own !== undefined) { return { fill: own, text: contrast(look.text, own) >= 4.5 ? look.text : textOn(own) }; }
  return { fill: look.code, text: look.text };
}

/** The look inside a panel: its own text colour, and links in it when the accent can't be read on its fill. */
export function panelLook(look: Look, colors: { readonly fill: string; readonly text: string }): Look {
  return { ...look, text: colors.text, accent: contrast(look.accent, colors.fill) >= MIN_CONTRAST ? look.accent : colors.text };
}


// ─── The slide dialect ───

/** Where and how a picture goes, from the words of its alt text. */
export interface PictureSpec {
  /** A background picture (`bg`): full-bleed, or one side of a split slide. */
  readonly bg: boolean;
  readonly side?: SlideSide | undefined;
  /** A split's share of the slide's width (0.5 when not given). */
  readonly share?: number | undefined;
  /** cover (fill, cropping) or contain (all of it shows). */
  readonly fit?: 'cover' | 'contain' | undefined;
  /** An inline picture's width or height in CSS pixels (`w:400`, `h:200`). */
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  /** An inline picture as large as the room it has (`fit`). */
  readonly grow?: boolean | undefined;
  /** The alt text without the placement words. */
  readonly alt: string;
}
export type SlideSide = 'left' | 'right';

/** Read a picture's alt text: `bg`, `left`/`right` (`right:40%`), `cover`/`contain`/`fit`, `w:400`, `h:200`. */
export function readPictureAlt(alt: string): PictureSpec {
  const words = alt.trim().split(/\s+/).filter((word) => word !== '');
  const bg = words.some((word) => word.toLowerCase() === 'bg');
  const rest: string[] = [];
  let side: SlideSide | undefined;
  let share: number | undefined;
  let fit: 'cover' | 'contain' | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let grow: boolean | undefined;
  for (const word of words) {
    const lower = word.toLowerCase();
    const sized = /^(w|width|h|height):(\d+(?:\.\d+)?)(?:px)?$/.exec(lower);
    const split = /^(left|right)(?::(\d+(?:\.\d+)?)%)?$/.exec(lower);
    if (lower === 'bg') { continue; }
    if (sized !== null) {
      const value = Math.min(4000, Number(sized[2]));
      if (sized[1]?.startsWith('w') === true) { width = value; } else { height = value; }
    } else if (bg && split !== null) {
      side = split[1] === 'left' ? 'left' : 'right';
      share = split[2] === undefined ? undefined : Math.min(0.8, Math.max(0.2, Number(split[2]) / 100));
    } else if (lower === 'cover' || lower === 'contain') {
      fit = lower;
    } else if (lower === 'fit') {
      if (bg) { fit = 'contain'; } else { grow = true; }
    } else {
      rest.push(word);
    }
  }
  return { bg, ...(side === undefined ? {} : { side }), ...(share === undefined ? {} : { share }), ...(fit === undefined ? {} : { fit }), ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }), ...(grow === undefined ? {} : { grow }), alt: rest.join(' ') };
}

/** A slide's background directive read: a fill, or a picture (a resource uri). */
export function readSlideBackground(text: string): { fill: Fill } | { picture: string } | undefined {
  const fill = readFill(text);
  if (fill !== undefined) { return { fill }; }
  const value = text.trim();
  return /^(?:hub|file|fs|images):/i.test(value) ? { picture: value } : undefined;
}

/** A dim directive's value (0 to 0.9): `0.4` or `40%`. */
export function readDim(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*(%?)$/.exec(text.trim());
  if (match === null) { return undefined; }
  const value = Number(match[1]) / (match[2] === '%' ? 100 : 1);
  return value >= 0 && value <= 0.9 ? value : undefined;
}

/** A panel's opening comment (`<!-- box -->`, `<!-- box: accent -->`): its tone, or undefined when it isn't one. */
export function boxOpen(html: string): string | undefined {
  const match = /^<!--\s*box\s*(?::\s*([#\w-]+)\s*)?-->$/i.exec(html.trim());
  if (match === null) { return undefined; }
  const tone = (match[1] ?? 'soft').toLowerCase();
  return BOX_TONES.some((one) => one === tone) || hexColor(tone) !== undefined ? tone : 'soft';
}

/** Whether a comment closes a panel (`<!-- /box -->`). */
export function isBoxClose(html: string): boolean {
  return /^<!--\s*\/\s*box\s*-->$/i.test(html.trim());
}

/** A table-look comment's look (`<!-- table: striped -->`), or undefined when it isn't one. */
export function tableLookOf(html: string): TableLook | undefined {
  const value = /^<!--\s*table\s*:\s*([\w-]+)\s*-->$/i.exec(html.trim())?.[1]?.toLowerCase();
  return TABLE_LOOKS.find((one) => one === value);
}

/** Whether a comment is one of the slide body's markers (column, panel, table look), which renderers read. */
export function isBodyMarker(html: string): boolean {
  return /^<!--\s*column\s*-->$/i.test(html.trim()) || boxOpen(html) !== undefined || isBoxClose(html) || /^<!--\s*table\s*:/i.test(html.trim());
}

/** The height a slide drawn as HTML (720 px, less its padding) leaves for a picture, in its pixels: less a line of title when it has one. */
export function pictureRoom(scale: number, titled: boolean): number {
  return 720 - 48 - 58 - (titled ? Math.round(68 * scale) : 0);
}

/** A callout's marker at the start of a blockquote's text (`[!note]`, `[!tip] A title`). */
export const CALLOUT_MARK = /^\[!(note|tip|important|warning|caution)\][ \t]*([^\n]*)\n?/i;
