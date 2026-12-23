/**
 * Word's equations → LaTeX, as our documents write maths: brackets as what they hold needs them, `cases`, `pmatrix` and
 * `aligned` for what Word keeps as brackets around rows, words in `\text`, and the commands people write (`\alpha`,
 * `\le`, `\sin`) for the signs that have one. The other way is `markdown/omml.ts`.
 */
import type { Element } from 'domhandler';
import { textContent } from 'domutils';
import { at, isOn, kids } from './ooxml.ts';

/** Signs and letters by the command that writes them. */
const COMMANDS: ReadonlyMap<string, string> = new Map(Object.entries({
  α: 'alpha', β: 'beta', γ: 'gamma', δ: 'delta', ε: 'varepsilon', ϵ: 'epsilon', ζ: 'zeta', η: 'eta', θ: 'theta', ϑ: 'vartheta', ι: 'iota', κ: 'kappa', λ: 'lambda', μ: 'mu', ν: 'nu', ξ: 'xi', π: 'pi', ρ: 'rho',
  σ: 'sigma', ς: 'varsigma', τ: 'tau', υ: 'upsilon', φ: 'varphi', ϕ: 'phi', χ: 'chi', ψ: 'psi', ω: 'omega', Γ: 'Gamma', Δ: 'Delta', Θ: 'Theta', Λ: 'Lambda', Ξ: 'Xi', Π: 'Pi', Σ: 'Sigma', Φ: 'Phi', Ψ: 'Psi', Ω: 'Omega',
  '×': 'times', '÷': 'div', '·': 'cdot', '⋅': 'cdot', '∙': 'cdot', '±': 'pm', '∓': 'mp', '∗': 'ast', '∘': 'circ', '°': '^\\circ', '⊕': 'oplus', '⊗': 'otimes',
  '≤': 'le', '≥': 'ge', '≠': 'ne', '≈': 'approx', '≡': 'equiv', '∼': 'sim', '≅': 'cong', '∝': 'propto', '≪': 'll', '≫': 'gg', '≔': 'coloneqq',
  '→': 'to', '←': 'leftarrow', '↔': 'leftrightarrow', '⇒': 'Rightarrow', '⇐': 'Leftarrow', '⇔': 'Leftrightarrow', '↦': 'mapsto', '⟶': 'longrightarrow', '⟹': 'Longrightarrow',
  '∞': 'infty', '∂': 'partial', '∇': 'nabla', '∀': 'forall', '∃': 'exists', '¬': 'neg', '∧': 'land', '∨': 'lor', '∈': 'in', '∉': 'notin', '∋': 'ni', '⊂': 'subset', '⊆': 'subseteq', '⊃': 'supset', '⊇': 'supseteq', '∪': 'cup', '∩': 'cap', '∅': 'emptyset',
  '…': 'ldots', '⋯': 'cdots', '⋮': 'vdots', '⋱': 'ddots', ℏ: 'hbar', ℓ: 'ell', '∣': 'mid', '∥': 'parallel', '⊥': 'perp', '∠': 'angle', '⟨': 'langle', '⟩': 'rangle', '⌊': 'lfloor', '⌋': 'rfloor', '⌈': 'lceil', '⌉': 'rceil', '‖': '|',
  ' ': ',', ' ': ',', ' ': ':', ' ': ';', ' ': ':', ' ': 'enspace', ' ': 'quad',
}));

/** Large operators by their command. */
const LARGE: ReadonlyMap<string, string> = new Map(Object.entries({
  '∑': 'sum', '∏': 'prod', '∐': 'coprod', '∫': 'int', '∬': 'iint', '∭': 'iiint', '∮': 'oint', '⋃': 'bigcup', '⋂': 'bigcap', '⋁': 'bigvee', '⋀': 'bigwedge', '⨁': 'bigoplus', '⨂': 'bigotimes',
}));

/** Accents by the character Word marks them with. */
const ACCENTS: ReadonlyMap<string, readonly [one: string, wide: string]> = new Map([
  ['̂', ['hat', 'widehat']], ['̃', ['tilde', 'widetilde']], ['̅', ['bar', 'overline']], ['̄', ['bar', 'overline']], ['̇', ['dot', 'dot']], ['̈', ['ddot', 'ddot']], ['⃗', ['vec', 'overrightarrow']],
  ['⃛', ['dddot', 'dddot']], ['̌', ['check', 'check']], ['̆', ['breve', 'breve']], ['́', ['acute', 'acute']], ['̀', ['grave', 'grave']], ['⃖', ['overleftarrow', 'overleftarrow']],
]);

/** The function names LaTeX has a command for. */
const FUNCTIONS = new Set('arccos arcsin arctan arg cos cosh cot coth csc deg det dim exp gcd hom inf ker lg lim liminf limsup ln log max min Pr sec sin sinh sup tan tanh'.split(' '));

/** Letter styles by Word's names for them. */
const SCRIPTS: ReadonlyMap<string, string> = new Map([['double-struck', 'mathbb'], ['script', 'mathcal'], ['fraktur', 'mathfrak'], ['sans-serif', 'mathsf'], ['monospace', 'mathtt']]);

/** What marks an empty place or applies a function: seen by nobody. */
const UNSEEN = /[\u200b\u2060-\u2064\ufeff]/g;

/** What a property of an element says (`m:naryPr/m:chr`), or undefined when it says nothing. */
const said = (node: Element, path: string) => { const found = at(node, path); return found === undefined ? undefined : found.attribs['m:val'] ?? ''; };

/** Words in maths, each sign as its command. */
function signs(text: string): string {
  let out = '';
  for (const char of text) {
    const command = COMMANDS.get(char);
    // a command's name would run on into a letter after it
    if (command !== undefined) { out += command.startsWith('^') ? command : /[a-z]$/i.test(command) ? `\\${command} ` : `\\${command}`; continue; }
    if (char === '−') { out += '-'; } else if (char === '′') { out += '\''; } else if (char === '″') { out += '\'\''; } else if (char === '\\') { out += '\\backslash '; } else if (/[%$#&_{}]/.test(char)) { out += `\\${char}`; } else if (/\s/.test(char) && char !== ' ') { out += '\\ '; } else { out += char; }
  }
  return out;
}

/** Words that aren't maths. */
const words = (text: string) => `\\text{${text.replace(/[\\{}$%#&_^~]/g, (char) => (char === '\\' ? '\\textbackslash ' : char === '^' || char === '~' ? '' : `\\${char}`))}}`;

/** One group, in braces unless it is a single letter or digit. */
const group = (tex: string) => (/^[A-Za-z0-9]$/.test(tex.trim()) ? tex.trim() : `{${tex.trim()}}`);
/** What a script stands on. */
const scripted = (tex: string) => (/^(?:[A-Za-z0-9]|\\[A-Za-z]+|\\(?:math\w+|operatorname|text)\{[^{}]*\})$/.test(tex.trim()) ? tex.trim() : `{${tex.trim()}}`);

const lettersOf = (node: Element) => kids(node, 'm:t').map((one) => textContent(one)).join('').replace(UNSEEN, '');
/** What a run says of its letters. */
const styleOf = (node: Element) => `${said(node, 'm:rPr/m:sty') ?? ''} ${said(node, 'm:rPr/m:scr') ?? ''} ${String(isOn(at(node, 'm:rPr/m:nor')))}`;

/** A run of maths. */
function run(node: Element, raw = lettersOf(node)): string {
  if (raw === '') { return ''; }
  if (isOn(at(node, 'm:rPr/m:nor'))) { return raw.trim() === '' ? '\\ ' : words(raw); }
  // letters may be the alphabets Unicode has for maths
  const text = raw.replace(/[\u{1d400}-\u{1d7ff}]/gu, (char) => char.normalize('NFKC'));
  const script = SCRIPTS.get(said(node, 'm:rPr/m:scr') ?? '');
  const style = said(node, 'm:rPr/m:sty');
  const letters = /^\p{L}+$/u.test(text);
  if (script !== undefined && /^[\p{L}\p{N}]+$/u.test(text)) { return `\\${script}{${text}}`; }
  if (/^[\p{L}\p{N}]+$/u.test(text) && (style === 'b' || style === 'bi')) { return style === 'b' && /^[\x20-\x7e]+$/.test(text) ? `\\mathbf{${text}}` : `\\boldsymbol{${signs(text).trim()}}`; }
  if (letters && style === 'p' && /^[A-Za-z]+$/.test(text)) { return FUNCTIONS.has(text) ? `\\${text} ` : text === 'mod' ? '\\bmod ' : `\\mathrm{${text}}`; }
  return signs(text);
}

/** Whether maths stands higher than a line, so brackets around it must grow. */
const tall = (tex: string) => /\\(?:frac|sum|prod|int|iint|oint|sqrt|begin|left|binom|under|over|big)|[\^_]\{/.test(tex);

/** Brackets by their character, as they grow with `\left` and as they stand. */
const bracket = (char: string) => ({ '{': '\\{', '}': '\\}', '⟨': '\\langle ', '⟩': '\\rangle ', '⌊': '\\lfloor ', '⌋': '\\rfloor ', '⌈': '\\lceil ', '⌉': '\\rceil ', '‖': '\\|', '': '.' })[char] ?? char;

/** The environment a matrix in these brackets is. */
const MATRICES: ReadonlyMap<string, string> = new Map([['()', 'pmatrix'], ['[]', 'bmatrix'], ['{}', 'Bmatrix'], ['||', 'vmatrix'], ['‖‖', 'Vmatrix']]);

const rowsOf = (matrix: Element) => kids(matrix, 'm:mr').map((row) => kids(row, 'm:e').map((cell) => inside(cell).trim()).join(' & ')).join(' \\\\ ');
/** Lines under each other; in them Word marks where they line up with an `&` of its own. */
const linesOf = (lines: Element) => kids(lines, 'm:e').map((line) => inside(line).replaceAll('\\&', ' &').trim()).join(' \\\\ ');

/** Something between brackets. */
function delimited(node: Element): string {
  const [open, close] = [said(node, 'm:dPr/m:begChr') ?? '(', said(node, 'm:dPr/m:endChr') ?? ')'];
  const parts = kids(node, 'm:e');
  const [part] = parts;
  const [only, more] = kids(part).filter((one) => one.name !== 'm:ctrlPr');
  if (parts.length === 1 && only !== undefined && more === undefined) {
    const environment = open === '{' && close === '' ? 'cases' : MATRICES.get(`${open}${close}`);
    if (only.name === 'm:m' && environment !== undefined) { return `\\begin{${environment}} ${rowsOf(only)} \\end{${environment}}`; }
    if (only.name === 'm:eqArr' && environment === 'cases') { return `\\begin{cases} ${linesOf(only)} \\end{cases}`; }
    if (only.name === 'm:f' && open === '(' && close === ')' && said(only, 'm:fPr/m:type') === 'noBar') { return `\\binom{${inside(at(only, 'm:num')).trim()}}{${inside(at(only, 'm:den')).trim()}}`; }
  }
  const held = parts.map((one) => inside(one).trim());
  const between = said(node, 'm:dPr/m:sepChr') ?? '|';
  const plain = open !== '' && close !== '' && held.length === 1 && !held.some(tall);
  if (plain) { return `${bracket(open)}${held.join('')}${bracket(close)}`; }
  return `\\left${bracket(open)} ${held.join(` \\middle${bracket(between === '' ? '|' : between)} `)} \\right${bracket(close)}`;
}

/** A large operator with its limits. */
function large(node: Element): string {
  const sign = said(node, 'm:naryPr/m:chr') ?? '∫';
  const name = LARGE.get(sign);
  const hidden = (which: 'sub' | 'sup') => isOn(at(node, `m:naryPr/m:${which}Hide`)) || at(node, `m:naryPr/m:${which}Hide`)?.attribs['m:val'] === '';
  const limit = (which: 'sub' | 'sup', mark: string) => { const tex = hidden(which) ? '' : inside(at(node, `m:${which}`)).trim(); return tex === '' ? '' : `${mark}${group(tex)}`; };
  return `${name === undefined ? signs(sign) : `\\${name}`}${limit('sub', '_')}${limit('sup', '^')} ${inside(at(node, 'm:e')).trim()}`;
}

/** A function's name, with what stands under it (`\lim_{x \to 0}`). */
function functionName(node: Element | undefined): string {
  const [only, more] = kids(node).filter((one) => one.name !== 'm:ctrlPr');
  if (only !== undefined && more === undefined && (only.name === 'm:limLow' || only.name === 'm:limUpp')) {
    const [name, limit] = [functionName(at(only, 'm:e')), inside(at(only, 'm:lim')).trim()];
    return /^\\[a-z]+$/.test(name) ? `${name}${only.name === 'm:limLow' ? '_' : '^'}${group(limit)}` : `\\${only.name === 'm:limLow' ? 'underset' : 'overset'}{${limit}}{${name}}`;
  }
  const letters = textContent(node === undefined ? [] : [node]).replace(UNSEEN, '');
  if (only !== undefined && more === undefined && only.name === 'm:r') { return FUNCTIONS.has(letters.trim()) ? `\\${letters.trim()}` : /^[A-Za-z ]+$/.test(letters) ? `\\operatorname{${letters.trim()}}` : inside(node); }
  return inside(node).trim();
}

/** Something with a mark over or under all of it. */
function marked(node: Element): string {
  const body = inside(at(node, 'm:e')).trim();
  const sign = said(node, 'm:groupChrPr/m:chr') ?? '⏟';
  const over = said(node, 'm:groupChrPr/m:pos') === 'top';
  const command = { '⏟': 'underbrace', '⏞': 'overbrace', '→': over ? 'overrightarrow' : 'underrightarrow', '←': over ? 'overleftarrow' : 'underleftarrow', '↔': over ? 'overleftrightarrow' : 'underleftrightarrow' }[sign];
  return command === undefined ? `\\${over ? 'overset' : 'underset'}{${signs(sign).trim()}}{${body}}` : `\\${command}{${body}}`;
}

/** Words over or under something: a brace's go on it as a script. */
function limited(node: Element, over: boolean): string {
  const body = inside(at(node, 'm:e')).trim();
  const limit = inside(at(node, 'm:lim')).trim();
  if (/^\\(?:under|over)brace\{.*\}$/s.test(body)) { return `${body}${over ? '^' : '_'}${group(limit)}`; }
  if (over && /^\\(?:to|longrightarrow)$/.test(body)) { return `\\xrightarrow{${limit}}`; }
  return /^\\(?:lim|max|min|sup|inf|limsup|liminf)$/.test(body) ? `${body}${over ? '^' : '_'}${group(limit)}` : `\\${over ? 'overset' : 'underset'}{${limit}}{${body}}`;
}

/** One element of an equation. */
function one(node: Element): string {
  const part = (name: string) => inside(at(node, `m:${name}`));
  switch (node.name) {
    case 'm:r': return run(node);
    case 'm:f': return said(node, 'm:fPr/m:type') === 'noBar' ? `\\genfrac{}{}{0pt}{}{${part('num').trim()}}{${part('den').trim()}}` : said(node, 'm:fPr/m:type') === 'lin' ? `${scripted(part('num'))}/${scripted(part('den'))}` : `\\frac{${part('num').trim()}}{${part('den').trim()}}`;
    case 'm:rad': { const root = part('deg').trim(); return `\\sqrt${root === '' ? '' : `[${root}]`}{${part('e').trim()}}`; }
    case 'm:sSup': return /^'+$/.test(part('sup').trim()) ? `${scripted(part('e'))}${part('sup').trim()}` : `${scripted(part('e'))}^${group(part('sup'))}`;
    case 'm:sSub': return `${scripted(part('e'))}_${group(part('sub'))}`;
    case 'm:sSubSup': return `${scripted(part('e'))}_${group(part('sub'))}^${group(part('sup'))}`;
    case 'm:sPre': return `{}_${group(part('sub'))}^${group(part('sup'))}${part('e')}`;
    case 'm:nary': return large(node);
    case 'm:d': return delimited(node);
    case 'm:func': { const name = functionName(at(node, 'm:fName')); const of = part('e'); return `${name}${/^[A-Za-z0-9]/.test(of) ? ' ' : ''}${of}`; }
    case 'm:acc': {
      const body = part('e').trim();
      const names = ACCENTS.get(said(node, 'm:accPr/m:chr') ?? '̂');
      return `\\${names?.[/^(?:.|\\[A-Za-z]+)$/u.test(body) ? 0 : 1] ?? 'hat'}{${body}}`;
    }
    case 'm:bar': return `\\${said(node, 'm:barPr/m:pos') === 'top' ? 'overline' : 'underline'}{${part('e').trim()}}`;
    case 'm:groupChr': return marked(node);
    case 'm:limLow': return limited(node, false);
    case 'm:limUpp': return limited(node, true);
    case 'm:m': return `\\begin{matrix} ${rowsOf(node)} \\end{matrix}`;
    case 'm:eqArr': return `\\begin{aligned} ${linesOf(node)} \\end{aligned}`;
    case 'm:borderBox': return at(node, 'm:borderBoxPr/m:strikeBLTR') === undefined && at(node, 'm:borderBoxPr/m:strikeTLBR') === undefined ? `\\boxed{${part('e').trim()}}` : `\\cancel{${part('e').trim()}}`;
    case 'm:phant': return at(node, 'm:phantPr/m:show') !== undefined && !isOn(at(node, 'm:phantPr/m:show')) ? `\\phantom{${part('e').trim()}}` : part('e');
    // words Word didn't mark as maths, and what holds more of it
    case 'w:r': return kids(node, 'w:t').map((text) => words(textContent(text))).join('');
    case 'w:del': case 'w:moveFrom': case 'w:rPr': return '';
    default: return node.name.endsWith('Pr') ? '' : inside(node);
  }
}

/** What an element holds, in a row. */
function inside(node: Element | undefined): string {
  const nodes = kids(node);
  let out = '';
  for (let index = 0; index < nodes.length; index += 1) {
    const here = nodes[index];
    if (here === undefined) { break; }
    if (here.name !== 'm:r') { out += one(here); continue; }
    // a word may be kept a letter to a run
    let raw = lettersOf(here);
    for (let next = nodes[index + 1]; next?.name === 'm:r' && /^\p{L}+$/u.test(raw) && /^\p{L}+$/u.test(lettersOf(next)) && styleOf(next) === styleOf(here); next = nodes[index + 1]) { raw += lettersOf(next); index += 1; }
    out += run(here, raw);
  }
  return out.replace(/(?:\\[:,; ] ?)*\\bmod (?:\\[:,; ] ?)*/g, '\\bmod ');
}

/** An equation (`m:oMath`, `m:oMathPara`) as LaTeX; several in one paragraph under each other. */
export function texOf(equation: Element): string {
  const lines = equation.name === 'm:oMathPara' ? kids(equation, 'm:oMath') : [equation];
  const tex = lines.map((line) => inside(line).replace(/ {2,}/g, ' ').replace(/ +(?=[_^}])/g, '').trim()).filter((line) => line !== '');
  return tex.length > 1 ? `\\begin{gathered} ${tex.join(' \\\\ ')} \\end{gathered}` : tex[0] ?? '';
}
