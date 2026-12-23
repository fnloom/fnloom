/**
 * LaTeX maths → Typst maths, with `tex2typst`. What it has no word for it passes on as it stands, and one word Typst
 * doesn't know stops the whole PDF: so the common commands it misses are written another way first, and a command
 * nobody knows is said (the document then shows the maths as it was written, and the check warns).
 */

import { tex2typst } from 'tex2typst';
import { readTex } from './tex.ts';

/** What the maths is in Typst's own markup, or why it can't be. */
export type TypstMaths = { readonly typst: string } | { readonly problem: string };

/** Commands `tex2typst` passes on by name that Typst knows by the same name. */
const SAME_NAME = new Set('arccos arcsin arctan arg cos cosh cot coth csc csch ctg deg degree det dim exp gcd hom inf ker lg lim liminf limsup ln log max min Pr sec sin sinh sup tan tanh tg'.split(' '));

/** Commands that only say how large or where: Typst works that out. */
const SIZES = /\\(?:limits|nolimits|middle|[bB]igg?[lrm]?)(?![a-zA-Z])\s*/g;

/** Commands with another spelling `tex2typst` knows. */
const SPELLED: ReadonlyMap<string, string> = new Map([['cfrac', 'dfrac'], ['stackrel', 'overset']]);

/** Commands around one group, drawn by Typst's own functions. */
const AROUND: ReadonlyMap<string, (inner: string) => string> = new Map([
  ['boxed', (inner: string) => `#box(stroke: 0.5pt, inset: (x: 4pt), outset: (y: 4pt), $display(${inner})$)`],
  ['phantom', (inner: string) => `#hide($${inner}$)`],
]);

/** Environments that only group what `aligned` groups too, and those that say nothing Typst needs. */
const ENVIRONMENTS: ReadonlyMap<string, string> = new Map([['split', 'aligned'], ['gathered', 'aligned'], ['gather', 'aligned'], ['equation', '']]);

/** Arrows with words over them. */
const ARROWS: ReadonlyMap<string, string> = new Map([['xrightarrow', '\\longrightarrow'], ['xleftarrow', '\\longleftarrow']]);

/** Where the group that opens at `open` ends (just after its `}`). */
function groupEnd(tex: string, open: number): number | undefined {
  let depth = 0;
  for (let at = open; at < tex.length; at += 1) {
    const char = tex[at];
    if (char === '\\') { at += 1; }
    if (char === '{') { depth += 1; }
    if (char === '}') {
      depth -= 1;
      if (depth === 0) { return at + 1; }
    }
  }
  return undefined;
}

/** The TeX with each `\name{…}` of `names` written as `write` says. */
function regrouped(tex: string, names: Iterable<string>, write: (name: string, inner: string) => string): string {
  const all = [...names];
  const found = new RegExp(`\\\\(${all.join('|')})\\s*(?=\\{)`).exec(tex);
  if (found === null) { return tex; }
  const open = found.index + found[0].length;
  const end = groupEnd(tex, open);
  if (end === undefined) { return tex; }
  return `${tex.slice(0, found.index)}${write(found[1] ?? '', tex.slice(open + 1, end - 1))}${regrouped(tex.slice(end), all, write)}`;
}

/** The TeX with each `\color{red}` that is a switch written around what it colours: the rest of its group, cell or line. */
function switched(tex: string): string {
  const found = /\\color\s*(\{[^{}]*\})/.exec(tex);
  if (found === null) { return tex; }
  const start = found.index + found[0].length;
  let depth = 0;
  let end = tex.length;
  for (const { 0: piece, index } of tex.slice(start).matchAll(/\\(?:[a-zA-Z]+|.)|[{}&]/gs)) {
    if (depth === 0 && ['}', '&', '\\\\', '\\right', '\\end'].includes(piece)) { end = start + index; break; }
    if (['{', '\\left', '\\begin'].includes(piece)) { depth += 1; }
    if (['}', '\\right', '\\end'].includes(piece)) { depth -= 1; }
  }
  return `${tex.slice(0, found.index)}\\textcolor${found[1] ?? ''}{${switched(tex.slice(start, end))}}${switched(tex.slice(end))}`;
}

/** The commands asked about so far, and whether `tex2typst` has a word of its own for each. */
const asked = new Map<string, boolean>();

function knows(name: string): boolean {
  const before = asked.get(name);
  if (before !== undefined) { return before; }
  let known = true;
  try { tex2typst(`\\${name}`, { nonStrict: false }); } catch (error) { known = !(error instanceof Error && error.message.includes('Unknown token')); }
  asked.set(name, known);
  return known;
}

function converted(tex: string): string {
  // what is drawn by a function of Typst's stands as a named operator until the rest is converted
  const held: string[] = [];
  const hold = (typst: string): string => `\\operatorname{fnheld${String(held.push(typst) - 1)}}`;
  let ready = regrouped(tex, AROUND.keys(), (name, inner) => hold(AROUND.get(name)?.(converted(inner)) ?? ''));
  ready = regrouped(ready, ARROWS.keys(), (name, inner) => `\\overset{${inner}}{${ARROWS.get(name) ?? ''}}`);
  ready = regrouped(ready, ['tag'], (_name, inner) => `\\qquad \\text{(${inner})}`);
  ready = ready.replace(SIZES, '').replace(/\\([a-zA-Z]+)/g, (written, name: string) => {
    const other = SPELLED.get(name);
    return other === undefined ? written : `\\${other}`;
  });
  ready = ready.replace(/\\(begin|end)\{([a-z]+)\*?\}/g, (written, edge: string, name: string) => {
    const other = ENVIRONMENTS.get(name);
    return other === undefined ? written : other === '' ? '' : `\\${edge}{${other}}`;
  });
  ready = ready.replace(/'{2,}(?!\s*\^)/g, (primes) => `^{${'\\prime '.repeat(primes.length)}}`);
  // a raised or lowered part on nothing, as in {}^{14}C
  ready = ready.replace(/\{\}(?=\s*[\^_])/g, () => hold('""'));
  for (const [written] of ready.matchAll(/\\(?:[a-zA-Z]+|.)/gs)) {
    const name = written.slice(1);
    if (/^[a-zA-Z]/.test(name) && !SAME_NAME.has(name) && !knows(name)) { throw new Error(`there is no way to write \\${name} there`); }
  }
  return tex2typst(ready).replace(/op\("fnheld(\d+)"\)/g, (_all, at: string) => held[Number(at)] ?? '');
}

/** LaTeX maths as Typst writes it. */
export function typstMaths(tex: string): TypstMaths {
  try { return { typst: converted(switched(readTex(tex.trim()))) }; } catch (error) { return { problem: error instanceof Error ? error.message : String(error) }; }
}
