/**
 * LaTeX maths as Word's own equations (OMML), so they can be edited in Word: KaTeX reads the LaTeX and gives MathML
 * (the same it gives an HTML file), and each MathML element becomes Word's. What Word has no form for is a problem in
 * words, and the caller draws a picture instead.
 */
import type { Document, Element } from 'domhandler';
import { isTag, textContent } from 'domutils';
import { parseDocument } from 'htmlparser2';
import katex from 'katex';
import { readTex } from './tex.ts';

/** The equation's inner markup (inside `m:oMath`), or why Word can't have it. */
export type Omml = { readonly omml: string } | { readonly problem: string };

/** Thrown inside for something Word has no form for. */
class NoForm extends Error {}

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tag = (name: string, inner: string) => `<m:${name}>${inner}</m:${name}>`;
const val = (name: string, value: string) => `<m:${name} m:val="${escapeXml(value)}"/>`;

/** How a run looks: what KaTeX says around it. */
interface Style {
  /** #rrggbb without its #. */
  readonly color?: string;
}

/** Word's words for MathML's letter styles: its alphabet and its slant. */
const VARIANTS: Readonly<Record<string, { readonly scr?: string; readonly sty: string }>> = {
  normal: { sty: 'p' }, italic: { sty: 'i' }, bold: { sty: 'b' }, 'bold-italic': { sty: 'bi' }, 'double-struck': { scr: 'double-struck', sty: 'p' }, script: { scr: 'script', sty: 'p' }, 'bold-script': { scr: 'script', sty: 'b' },
  fraktur: { scr: 'fraktur', sty: 'p' }, 'bold-fraktur': { scr: 'fraktur', sty: 'b' }, 'sans-serif': { scr: 'sans-serif', sty: 'p' }, 'bold-sans-serif': { scr: 'sans-serif', sty: 'b' }, 'sans-serif-italic': { scr: 'sans-serif', sty: 'i' }, 'sans-serif-bold-italic': { scr: 'sans-serif', sty: 'bi' }, monospace: { scr: 'monospace', sty: 'p' },
};

/** Signs Word sets as large operators with limits of their own. */
const LARGE = new Set('∑∏∐∫∬∭⨌∮∯∰⋃⋂⨆⋁⋀⨁⨂⨀⨄');
/** Those whose limits stand beside them unless they are written above and below. */
const INTEGRALS = new Set('∫∬∭⨌∮∯∰');
/** Signs a large operator's own term ends at. */
const ENDS = new Set('=≠<>≤≥≈≡∼≃≅→←↔⇒⇐⇔⟹⟸⟺∈∉⊂⊆+−-±∓,;');
/** Accents as the combining character Word's accent takes. */
const ACCENTS: Readonly<Record<string, string>> = {
  '^': '̂', 'ˆ': '̂', '~': '̃', '˜': '̃', 'ˉ': '̄', '¯': '̄', '⃗': '⃗', '→': '⃗', '←': '⃖', '˙': '̇', '¨': '̈', '⃛': '⃛', '...': '⃛', '˘': '̆', 'ˇ': '̌', '´': '́', '`': '̀', 'ˋ': '̀', 'ˊ': '́', '˚': '̊',
};
/** Signs drawn over or under all of something, as wide as it. */
const SPREAD = new Set('⏞⏟⎴⎵⏜⏝→←↔⇒⇐⇔⇀↼⇁↽');

/** A run. An empty place is a space of no width: Word marks a place with nothing in it by a dotted box. */
function run(text: string, sty: string | undefined, style: Style, more: { scr?: string | undefined; plain?: boolean } = {}): string {
  if (text === '') { return ''; }
  const own = more.plain === true ? '<m:nor/>' : `${more.scr === undefined ? '' : val('scr', more.scr)}${sty === undefined ? '' : val('sty', sty)}`;
  const bold = sty === 'b' || sty === 'bi' ? '<w:b/>' : '';
  const slant = sty === 'i' || sty === 'bi' ? '<w:i/>' : '';
  return `<m:r>${own === '' ? '' : tag('rPr', own)}<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/>${bold}${slant}${style.color === undefined ? '' : `<w:color w:val="${style.color}"/>`}</w:rPr><m:t xml:space="preserve">${escapeXml(text.normalize('NFC'))}</m:t></m:r>`;
}
const filled = (inner: string) => (inner === '' ? run('​', 'p', {}) : inner);
const place = (name: string, inner: string) => tag(name, filled(inner));

const kidsOf = (node: Element | Document | undefined): Element[] => (node?.children ?? []).filter((child): child is Element => isTag(child));
/** Groups that say nothing of their own. */
const WRAPS = new Set(['mrow', 'mstyle', 'mpadded']);

/** What an element is once the groups around it are taken off (a colour is kept: it says something). */
function bare(node: Element | undefined): Element | undefined {
  let here = node;
  while (here !== undefined && (WRAPS.has(here.name) || ((here.name === 'mo' || here.name === 'mi') && kidsOf(here).length === 1)) && here.attribs['mathcolor'] === undefined && kidsOf(here).length === 1) { [here] = kidsOf(here); }
  return here;
}

/** An operator's sign, when an element is only that. */
function signOf(node: Element | undefined): string | undefined {
  const one = bare(node);
  return one?.name === 'mo' && kidsOf(one).length === 0 ? textContent(one) : undefined;
}

/** A name such as sin or lim, when an element is one: KaTeX puts an invisible "function of" sign after it. */
const APPLY = '⁡';

const COLORS: Readonly<Record<string, string>> = {
  red: 'FF0000', blue: '0000FF', green: '008000', black: '000000', white: 'FFFFFF', gray: '808080', grey: '808080', orange: 'FFA500', purple: '800080', brown: 'A52A2A', teal: '008080',
  cyan: '00FFFF', magenta: 'FF00FF', yellow: 'FFFF00', pink: 'FFC0CB', violet: 'EE82EE',
};

/** KaTeX's colours as Word takes them. */
function colorOf(value: string | undefined): string | undefined {
  if (value === undefined) { return undefined; }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex !== undefined) { return (hex.length === 3 ? Array.from(hex, (char) => char + char).join('') : hex).toUpperCase(); }
  return COLORS[value.toLowerCase()];
}

/** A space as the character as wide. */
function spaceOf(width: string | undefined): string {
  const em = Number.parseFloat(width ?? '0');
  if (!(em > 0)) { return ''; }
  if (em < 0.2) { return ' '; }
  if (em < 0.26) { return ' '; }
  if (em < 0.45) { return ' '; }
  if (em < 0.9) { return ' '; }
  return ' '.repeat(Math.min(8, Math.round(em)));
}

/** Elements in a row. */
function many(nodes: readonly Element[], style: Style): string {
  const flat = nodes.flatMap((node): Element[] => (node.name === 'mrow' && !fenced(node) ? kidsOf(node) : [node]));
  let out = '';
  for (let index = 0; index < flat.length; index += 1) {
    const node = flat[index];
    if (node === undefined) { break; }
    const large = largeOf(node);
    if (large !== undefined) {
      const [term, next] = termOf(flat, index + 1);
      out += tag('nary', `${tag('naryPr', `${val('chr', large.sign)}${val('limLoc', large.beside ? 'subSup' : 'undOvr')}${large.sub === undefined ? val('subHide', '1') : ''}${large.sup === undefined ? val('supHide', '1') : ''}`)}${tag('sub', large.sub === undefined ? '' : filled(one(large.sub, style)))}${tag('sup', large.sup === undefined ? '' : filled(one(large.sup, style)))}${place('e', many(term, style))}`);
      index = next - 1;
      continue;
    }
    const named = flat[index + 1];
    const name = functionName(node, named, style);
    if (name !== undefined) {
      const [argument, next] = argumentOf(flat, index + (name.own ? 1 : 2));
      out += tag('func', `${tag('fName', name.omml)}${place('e', many(argument, style))}`);
      index = next - 1;
      continue;
    }
    out += one(node, style);
  }
  return out;
}

/** A function's name: `sin` with the sign after it, or `lim` with something under it. */
function functionName(node: Element, next: Element | undefined, style: Style): { omml: string; own: boolean } | undefined {
  if (node.name === 'mi' && next?.name === 'mo' && textContent(next) === APPLY) { return { omml: one(node, style), own: false }; }
  const inner = ['munder', 'mover', 'munderover', 'msub', 'msup', 'msubsup'].includes(node.name) ? kidsOf(node)[0] : undefined;
  return inner !== undefined && textContent(inner).endsWith(APPLY) ? { omml: one(node, style), own: true } : undefined;
}

/** What a function is of: one thing, or what stands in brackets. Gives where the row goes on. */
function argumentOf(row: readonly Element[], from: number): [Element[], number] {
  let start = from;
  while (row[start]?.name === 'mspace') { start += 1; }
  const first = row[start];
  if (first === undefined || largeOf(first) !== undefined || ENDS.has(signOf(first) ?? '') || functionName(first, row[start + 1], {}) !== undefined) { return [[], from]; }
  if (!['(', '[', '{'].includes(signOf(first) ?? '')) { return [row.slice(from, start + 1), start + 1]; }
  let depth = 0;
  for (let index = start; index < row.length; index += 1) {
    const sign = signOf(row[index]) ?? '';
    if (['(', '[', '{'].includes(sign)) { depth += 1; }
    if ([')', ']', '}'].includes(sign)) { depth -= 1; }
    if (depth === 0) { return [row.slice(from, index + 1), index + 1]; }
  }
  return [row.slice(from, start + 1), start + 1];
}

/** What a large operator is over: up to the next sum or relation. */
function termOf(row: readonly Element[], from: number): [Element[], number] {
  let to = from;
  let depth = 0;
  while (to < row.length) {
    const sign = signOf(row[to]) ?? '';
    if (['(', '[', '{'].includes(sign)) { depth += 1; }
    if ([')', ']', '}'].includes(sign)) { depth -= 1; if (depth < 0) { break; } }
    if (depth === 0 && to > from && ENDS.has(sign)) { break; }
    to += 1;
  }
  return [row.slice(from, to), to];
}

/** A large operator, with its limits. */
function largeOf(node: Element): { sign: string; beside: boolean; sub?: Element | undefined; sup?: Element | undefined } | undefined {
  const alone = signOf(node);
  if (alone !== undefined) { return LARGE.has(alone) ? { sign: alone, beside: INTEGRALS.has(alone) } : undefined; }
  if (!['msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover'].includes(node.name)) { return undefined; }
  const [base, first, second] = kidsOf(node);
  const sign = signOf(base);
  if (sign === undefined || !LARGE.has(sign)) { return undefined; }
  const over = node.name === 'msup' || node.name === 'mover';
  return { sign, beside: node.name.startsWith('msu'), sub: over ? undefined : first, sup: over ? first : second };
}

/** Whether a row is something between brackets that grow with it (`\left( … \right)`). */
function fenced(node: Element): boolean {
  const inner = kidsOf(node);
  const [first, last] = [inner[0], inner.at(-1)];
  const fence = (one: Element | undefined) => one?.name === 'mo' && one.attribs['fence'] === 'true' && one.attribs['minsize'] === undefined;
  return inner.length > 1 && (fence(first) || (fence(last) && inner.length === 2));
}

/** Brackets as Word's own, which grow with what they hold. */
function brackets(node: Element, style: Style): string {
  const inner = kidsOf(node);
  const isFence = (one: Element | undefined): one is Element => one?.name === 'mo' && one.attribs['fence'] === 'true';
  const open = isFence(inner[0]) ? inner.shift() : undefined;
  const close = isFence(inner.at(-1)) ? inner.pop() : undefined;
  const parts: Element[][] = [[]];
  let between: string | undefined;
  for (const one of inner) {
    if (isFence(one) && one.attribs['minsize'] === undefined) {
      between ??= textContent(one);
      if (textContent(one) !== between) { throw new NoForm('it has two kinds of \\middle in one pair of brackets'); }
      parts.push([]);
    } else { parts.at(-1)?.push(one); }
  }
  // KaTeX writes a bar as "divides"; Word grows the plain one
  const sign = (one: Element | undefined) => { const text = one === undefined ? '' : textContent(one); return text === '∣' ? '|' : text === '∥' ? '‖' : text === '.' ? '' : text; };
  return tag('d', `${tag('dPr', `${val('begChr', sign(open))}${between === undefined ? '' : val('sepChr', between === '∣' ? '|' : between)}${val('endChr', sign(close))}`)}${parts.map((part) => place('e', many(part, style))).join('')}`);
}

/** A script's base: nothing when there is none (`{}^{14}C`). */
const base = (node: Element | undefined, style: Style) => place('e', node === undefined ? '' : one(node, style));

/** Something over (or under) something. */
function stacked(node: Element, side: 'over' | 'under', body: string, mark: Element | undefined, style: Style): string {
  const sign = signOf(mark);
  const accent = node.attribs['accent'] === 'true' || node.attribs['accentunder'] === 'true';
  if (sign !== undefined && accent && (sign === '‾' || sign === '_')) { return tag('bar', `${tag('barPr', val('pos', side === 'over' ? 'top' : 'bot'))}${place('e', body)}`); }
  if (sign !== undefined && accent && side === 'over' && ACCENTS[sign] !== undefined) { return tag('acc', `${tag('accPr', val('chr', ACCENTS[sign]))}${place('e', body)}`); }
  if (sign !== undefined && SPREAD.has(sign)) { return tag('groupChr', `${tag('groupChrPr', `${val('chr', sign)}${val('pos', side === 'over' ? 'top' : 'bot')}${val('vertJc', side === 'over' ? 'bot' : 'top')}`)}${place('e', body)}`); }
  const limit = mark === undefined ? '' : one(mark, style);
  return tag(side === 'over' ? 'limUpp' : 'limLow', `${place('e', body)}${place('lim', limit)}`);
}

/** Rows of cells: lines lined up at their signs, or a matrix. */
function table(node: Element, style: Style): string {
  if (node.attribs['width'] !== undefined) { throw new NoForm('\\tag has no form there (give the equation an id instead: $$ {#eq-name})'); }
  const rows = kidsOf(node).filter((row) => row.name === 'mtr').map((row) => kidsOf(row));
  const columns = Math.max(1, ...rows.map((row) => row.length));
  const sides = (node.attribs['columnalign'] ?? '').split(/\s+/);
  const lines = (node.attribs['rowlines'] ?? '') + (node.attribs['columnlines'] ?? '') + (node.attribs['frame'] ?? '');
  if (/solid|dashed/.test(lines)) { throw new NoForm('a matrix has no lines there'); }
  const lined = columns > 1 && columns % 2 === 0 && sides.slice(0, columns).every((side, index) => side === (index % 2 === 0 ? 'right' : 'left'));
  if (lined || columns === 1) {
    return tag('eqArr', rows.map((row) => place('e', row.map((cell, index) => `${index === 0 ? '' : run('&', undefined, {})}${many(kidsOf(cell), style)}`).join(''))).join(''));
  }
  const shape = Array.from({ length: columns }, (_unused, index) => tag('mc', tag('mcPr', `${val('count', '1')}${val('mcJc', sides[index] === 'left' || sides[index] === 'right' ? sides[index] : 'center')}`))).join('');
  return tag('m', `${tag('mPr', tag('mcs', shape))}${rows.map((row) => tag('mr', Array.from({ length: columns }, (_unused, index) => place('e', many(kidsOf(row[index]), style))).join(''))).join('')}`);
}

/** One element. */
function one(node: Element, style: Style): string {
  const kids = kidsOf(node);
  const [first, second, third] = kids;
  const color = colorOf(node.attribs['mathcolor']) ?? style.color;
  const own: Style = color === undefined ? style : { color };
  const words = textContent(node);
  switch (node.name) {
    case 'mrow': return fenced(node) ? brackets(node, own) : many(kids, own);
    case 'mstyle': case 'mpadded': return many(kids, own);
    case 'mi': {
      if (kids.length > 0) { return many(kids, own); }
      const variant = VARIANTS[node.attribs['mathvariant'] ?? (Array.from(words).length === 1 ? 'italic' : 'normal')];
      if (variant === undefined) { throw new NoForm(`its letters are ${node.attribs['mathvariant'] ?? 'unknown'}`); }
      return run(words, variant.sty, own, { scr: variant.scr });
    }
    case 'mn': { const variant = VARIANTS[node.attribs['mathvariant'] ?? 'normal']; return run(words, variant?.sty ?? 'p', own, { scr: variant?.scr }); }
    // an operator in words (mod) with room at its sides
    case 'mo': return kids.length > 0 ? `${run(spaceOf(node.attribs['lspace']), 'p', own)}${many(kids, own)}${run(spaceOf(node.attribs['rspace']), 'p', own)}` : words === APPLY ? '' : run(words, 'p', own);
    case 'mtext': return /^\s*$/.test(words) ? run(words, 'p', own) : run(words, undefined, own, { plain: true });
    case 'mspace': return run(node.attribs['linebreak'] === 'newline' ? '' : spaceOf(node.attribs['width']), 'p', own);
    case 'mfrac': return tag('f', `${/^0(?:px|em)?$/.test(node.attribs['linethickness'] ?? '') ? tag('fPr', val('type', 'noBar')) : ''}${place('num', first === undefined ? '' : one(first, own))}${place('den', second === undefined ? '' : one(second, own))}`);
    case 'msqrt': return tag('rad', `${tag('radPr', val('degHide', '1'))}<m:deg/>${place('e', many(kids, own))}`);
    case 'mroot': return tag('rad', `${place('deg', second === undefined ? '' : one(second, own))}${base(first, own)}`);
    case 'msup': return largeAlone(node, own) ?? tag('sSup', `${base(first, own)}${place('sup', second === undefined ? '' : one(second, own))}`);
    case 'msub': return largeAlone(node, own) ?? tag('sSub', `${base(first, own)}${place('sub', second === undefined ? '' : one(second, own))}`);
    case 'msubsup': return largeAlone(node, own) ?? tag('sSubSup', `${base(first, own)}${place('sub', second === undefined ? '' : one(second, own))}${place('sup', third === undefined ? '' : one(third, own))}`);
    case 'mover': return largeAlone(node, own) ?? stacked(node, 'over', first === undefined ? '' : one(first, own), second, own);
    case 'munder': return largeAlone(node, own) ?? stacked(node, 'under', first === undefined ? '' : one(first, own), second, own);
    case 'munderover': return largeAlone(node, own) ?? stacked(node, 'over', stacked(node, 'under', first === undefined ? '' : one(first, own), second, own), third, own);
    case 'mtable': return table(node, own);
    case 'mphantom': return tag('phant', `${tag('phantPr', val('show', '0'))}${place('e', many(kids, own))}`);
    case 'menclose': {
      const inner = place('e', many(kids, own));
      const hidden = ['hideTop', 'hideBot', 'hideLeft', 'hideRight'].map((side) => val(side, '1')).join('');
      const strikes = (node.attribs['notation'] ?? '').split(/\s+/).map((name) => ({ updiagonalstrike: 'strikeBLTR', downdiagonalstrike: 'strikeTLBR', horizontalstrike: 'strikeH', verticalstrike: 'strikeV' })[name]);
      if (node.attribs['notation'] === 'box') { return tag('borderBox', inner); }
      if (strikes.some((strike) => strike === undefined)) { throw new NoForm('what is drawn around it has no form there'); }
      return tag('borderBox', `${tag('borderBoxPr', `${hidden}${strikes.map((strike) => val(strike ?? '', '1')).join('')}`)}${inner}`);
    }
    case 'mglyph': case 'none': case 'annotation': return '';
    default: throw new NoForm(`KaTeX's ${node.name} has no form there`);
  }
}

/** A large operator with nothing after it in its group. */
function largeAlone(node: Element, style: Style): string | undefined {
  return largeOf(node) === undefined ? undefined : many([node], style);
}

/** The colour KaTeX is asked to mark commands it won't run with: nothing else has it. */
const REFUSED = '#fe01fd';

/** LaTeX as Word's equation, in a colour (without its #) when its text has one. */
export function ommlOf(tex: string, display: boolean, color?: string): Omml {
  let mathml: string;
  try {
    mathml = katex.renderToString(readTex(tex.trim()), { displayMode: display, output: 'mathml', throwOnError: true, strict: 'ignore', errorColor: REFUSED });
  } catch (error) {
    return { problem: `it can't be read (${(error instanceof Error ? error.message : String(error)).replace(/^KaTeX parse error:\s*/, '').split('\n')[0] ?? ''})` };
  }
  if (mathml.includes(REFUSED)) { return { problem: 'it has a command which isn\'t allowed' }; }
  try {
    const math = kidsOf(kidsOf(parseDocument(mathml, { xmlMode: true }))[0])[0];
    const semantics = math === undefined ? undefined : kidsOf(math)[0];
    const omml = many((semantics?.name === 'semantics' ? kidsOf(semantics) : math === undefined ? [] : kidsOf(math)).filter((node) => node.name !== 'annotation'), color === undefined ? {} : { color });
    return omml === '' ? { problem: 'it is empty' } : { omml };
  } catch (error) {
    if (error instanceof NoForm) { return { problem: error.message }; }
    throw error;
  }
}
