/**
 * Conditional formatting: our rules as IronCalc's (which evaluates them and writes them into the XLSX), IronCalc's read
 * back from a file as ours, and each cell's evaluated look under the rules (its fill, text colour, bold, icon, data
 * bar), which the grid asks the hub for and the picture of a range draws. Rules apply in the order they are listed:
 * the first one listed has the highest priority, as in a spreadsheet's rule list.
 */
import { UserModel, type CfRule, type CfRuleInput, type Cfvo, type Color, type Dxf, type Icon, type IconThreshold, type Model, type ValueOperator } from '@ironcalc/nodejs';
import { a1, MAX_COL, MAX_ROW, parseRange, usedArea, type Area, type Workbook } from '../../shared/sheet.ts';
import { longColour } from '../../shared/sheet-look.ts';
import { COMPARE_OPS, type RuleStyle, type SheetRule, type SheetRuleEntry } from '../../shared/sheet-style.ts';

/** A cell's look under the rules: only what a rule changed. */
export interface RuleLook {
  fill?: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  /** An icon (its glyph) in its colour. */
  icon?: { glyph: string; color: string };
  /** A data bar: its colour and how far it reaches (0–1). */
  bar?: { color: string; value: number };
}

/** The bar colour when a rule names none. */
export const BAR_COLOUR = '#638ec6';
/** Each icon set's icons, low to high, and colours. */
const ICONS: Readonly<Record<'arrows' | 'traffic' | 'stars' | 'flags', { icon: Icon; excel: string; colours: [string, string, string] }>> = {
  arrows: { icon: 'ArrowUp', excel: '3Arrows', colours: ['#e43400', '#ffb628', '#2e9e45'] },
  traffic: { icon: 'Circle', excel: '3TrafficLights1', colours: ['#e43400', '#ffb628', '#2e9e45'] },
  // Excel's main icon sets have no stars (they are a later extension): the XLSX shows its three symbols instead
  stars: { icon: 'Star', excel: '3Symbols2', colours: ['#b0b0b0', '#ffb628', '#f2a900'] },
  flags: { icon: 'Flag', excel: '3Flags', colours: ['#e43400', '#ffb628', '#2e9e45'] },
};
const ARROWS: Icon[] = ['ArrowDown', 'ArrowRight', 'ArrowUp'];

/** The glyph an icon draws as. */
export function iconGlyph(icon: Icon): string {
  switch (icon) {
    case 'ArrowUp': case 'TriangleUp': case 'TriangleUpFilled': return '▲';
    case 'ArrowDown': case 'TriangleDown': case 'TriangleDownFilled': return '▼';
    case 'ArrowRight': return '▶';
    case 'ArrowAngleUp': return '◥';
    case 'ArrowAngleDown': return '◢';
    case 'Star': return '★';
    case 'Flag': return '⚑';
    case 'Check': return '✔';
    case 'Cross': return '✖';
    case 'Exclamation': return '!';
    case 'Heart': return '♥';
    case 'Circle': case 'FlatRectangle': case 'Rhombus': case 'ThumbsUp': case 'ThumbsDown': return '●';
  }
}

/** A rule's style as IronCalc's differential format. */
function dxfOf(style: RuleStyle): Dxf {
  const font = {
    ...(style.color === undefined ? {} : { color: longColour(style.color).toUpperCase() }),
    ...(style.bold === undefined ? {} : { b: style.bold }),
  };
  return {
    ...(Object.keys(font).length === 0 ? {} : { font }),
    ...(style.fill === undefined ? {} : { fill: { color: longColour(style.fill).toUpperCase() } }),
  };
}

/** A compared value as a formula: a number as it is, text quoted, a formula as written. */
function operand(value: number | string): string {
  if (typeof value === 'number') { return String(value); }
  if (value.startsWith('=')) { return value.slice(1); }
  return /^[-+]?\d+(?:\.\d+)?$/.test(value.trim()) ? value.trim() : `"${value.replace(/"/g, '""')}"`;
}

const OPERATORS: Readonly<Record<'>' | '>=' | '<' | '<=' | '=' | '!=' | 'between', ValueOperator>> = {
  '>': 'GreaterThan', '>=': 'GreaterThanOrEqual', '<': 'LessThan', '<=': 'LessThanOrEqual', '=': 'Equal', '!=': 'NotEqual', between: 'Between',
};

/** Our rule as IronCalc's. */
export function cfRuleOf(rule: SheetRule): CfRuleInput {
  switch (rule.kind) {
    case 'scale': {
      const [low, mid, high] = rule.colors.length === 3 ? rule.colors : [rule.colors[0], undefined, rule.colors[1]];
      const min: Cfvo = 'Min';
      const middle: Cfvo = { Percentile: 50 };
      const max: Cfvo = 'Max';
      const thresholds = [
        { cfvo: min, color: longColour(low).toUpperCase() },
        ...(mid === undefined ? [] : [{ cfvo: middle, color: longColour(mid).toUpperCase() }]),
        { cfvo: max, color: longColour(high).toUpperCase() },
      ];
      return { type: 'ColorScale', thresholds };
    }
    case 'bar': return { type: 'DataBar', min: null, max: null, positive_color: longColour(rule.color ?? BAR_COLOUR).toUpperCase(), negative_color: '#FF0000', is_gradient: false, show_value: true };
    case 'icons': {
      const set = ICONS[rule.set];
      const icons: Icon[] = rule.set === 'arrows' ? ARROWS : [set.icon, set.icon, set.icon];
      const thresholds: IconThreshold[] = [0, 33, 67].map((percent, at) => ({ icon: icons[at] ?? set.icon, cfvo: { Percent: percent }, color: set.colours[at] ?? '#000000', is_strict: false }));
      return { type: 'IconSet', thresholds, show_value: true };
    }
    case 'compare': return { type: 'CellIs', operator: OPERATORS[rule.op], formula: operand(rule.value), formula2: rule.op === 'between' ? operand(rule.value2 ?? rule.value) : null, format: dxfOf(rule.style), stop_if_true: false };
    case 'text': return { type: 'Text', operator: 'Contains', value: rule.contains, format: dxfOf(rule.style), stop_if_true: false };
    case 'top': return { type: 'Top10', rank: rule.count, percent: rule.percent === true, format: dxfOf(rule.style), stop_if_true: false };
    case 'bottom': return { type: 'Bottom10', rank: rule.count, percent: rule.percent === true, format: dxfOf(rule.style), stop_if_true: false };
    case 'duplicates': return { type: 'DuplicateValues', format: dxfOf(rule.style), stop_if_true: false };
    case 'blanks': return { type: 'Blanks', format: dxfOf(rule.style), stop_if_true: false };
    case 'errors': return { type: 'Errors', format: dxfOf(rule.style), stop_if_true: false };
    case 'above-average': return { type: 'AboveAverage', format: dxfOf(rule.style), stop_if_true: false };
    case 'below-average': return { type: 'BelowAverage', format: dxfOf(rule.style), stop_if_true: false };
    case 'formula': return { type: 'Formula', formula: rule.formula.replace(/^=/, ''), format: dxfOf(rule.style), stop_if_true: false };
  }
}

/** The Excel icon set names of a sheet's icon rules, in the order they are added to the model (the last listed first). */
export function excelIconSets(rules: readonly SheetRuleEntry[]): string[] {
  return [...rules].reverse().flatMap((entry) => (entry.rule.kind === 'icons' ? [ICONS[entry.rule.set].excel] : []));
}

/** Each comparison in a formula. */
const FORMULA_OPS: Readonly<Record<'>' | '>=' | '<' | '<=' | '=' | '!=', string>> = { '>': '>', '>=': '>=', '<': '<', '<=': '<=', '=': '=', '!=': '<>' };

/**
 * A rule as it is evaluated here. IronCalc's compare rule only compares with a number: one with text or a formula is
 * the formula it stands for, on the range's first cell (the file keeps the compare rule, which Excel evaluates).
 */
function evaluatedRule(rule: SheetRule, first: string): SheetRule {
  if (rule.kind !== 'compare') { return rule; }
  const [low, high] = [operand(rule.value), operand(rule.value2 ?? rule.value)];
  const plain = (text: string) => /^[-+]?\d+(?:\.\d+)?$/.test(text);
  if (plain(low) && (rule.op !== 'between' || plain(high))) { return rule; }
  const formula = rule.op === 'between' ? `=AND(${first}>=${low},${first}<=${high})` : `=${first}${FORMULA_OPS[rule.op]}${low}`;
  return { kind: 'formula', formula, style: rule.style };
}

/** A model with every sheet's rules added (the first listed on top): to save as a file, or (`evaluating`) to work out their looks. */
export function withRules(model: Model, book: Workbook, evaluating = false, problems: Array<{ sheet?: string; where?: string; message: string }> = []): UserModel {
  const user = UserModel.fromBytes(model.toBytes());
  user.pauseEvaluation();
  book.sheets.forEach((sheet, index) => {
    for (const entry of [...(sheet.rules ?? [])].reverse()) {
      const range = parseRange(entry.range);
      if (range === undefined || range.sheet !== undefined) {
        problems.push({ sheet: sheet.name, where: `${sheet.name}!${entry.range}`, message: `The rule range "${entry.range}" on ${sheet.name} is not a range of this sheet (A1:D20, B:B).` });
        continue;
      }
      try {
        user.addConditionalFormatting(index, entry.range, cfRuleOf(evaluating ? evaluatedRule(entry.rule, a1({ row: range.area.top, col: range.area.left })) : entry.rule));
      } catch (error) {
        problems.push({ sheet: sheet.name, where: `${sheet.name}!${entry.range}`, message: `The ${entry.rule.kind} rule on ${sheet.name}!${entry.range} can't be added: ${error instanceof Error ? error.message : String(error)}.` });
      }
    }
  });
  user.resumeEvaluation();
  user.evaluate();
  return user;
}

/** The most cells whose rule looks are worked out at once. */
export const MAX_LOOK_CELLS = 10_000;

/**
 * Each cell's look under its sheet's rules, where a rule changed it: the cells of each rule's range (whole rows and
 * columns stop at the used area), within `area` when given.
 */
export function ruleLooks(user: UserModel, book: Workbook, index: number, area?: Area): Map<string, RuleLook> {
  const sheet = book.sheets[index];
  const looks = new Map<string, RuleLook>();
  if (sheet === undefined || (sheet.rules ?? []).length === 0) { return looks; }
  const used = usedArea(sheet) ?? { top: 1, left: 1, bottom: 1, right: 1 };
  const base = new Map<string, ReturnType<UserModel['getCellStyle']>>();
  for (const entry of sheet.rules ?? []) {
    const range = parseRange(entry.range)?.area;
    if (range === undefined) { continue; }
    const clip: Area = {
      top: Math.max(range.top, area?.top ?? 1), left: Math.max(range.left, area?.left ?? 1),
      bottom: Math.min(range.bottom === MAX_ROW ? used.bottom : range.bottom, area?.bottom ?? MAX_ROW),
      right: Math.min(range.right === MAX_COL ? used.right : range.right, area?.right ?? MAX_COL),
    };
    for (let row = clip.top; row <= clip.bottom; row += 1) {
      for (let col = clip.left; col <= clip.right; col += 1) {
        const key = a1({ row, col });
        if (base.has(key)) { continue; }
        if (base.size >= MAX_LOOK_CELLS) { return looks; }
        const plain = user.getCellStyle(index, row, col);
        base.set(key, plain);
        const extended = user.getExtendedCellStyle(index, row, col);
        const look: RuleLook = {};
        const fill = typeof extended.style.fill.color === 'string' ? extended.style.fill.color.toLowerCase() : undefined;
        if (fill !== undefined && fill !== (typeof plain.fill.color === 'string' ? plain.fill.color.toLowerCase() : undefined)) { look.fill = fill; }
        const color = typeof extended.style.font.color === 'string' ? extended.style.font.color.toLowerCase() : undefined;
        if (color !== undefined && color !== (typeof plain.font.color === 'string' ? plain.font.color.toLowerCase() : undefined)) { look.color = color; }
        if (extended.style.font.b && !plain.font.b) { look.bold = true; }
        if (extended.style.font.i && !plain.font.i) { look.italic = true; }
        if (extended.icon !== null) { look.icon = { glyph: iconGlyph(extended.icon.icon), color: typeof extended.icon.color === 'string' ? extended.icon.color.toLowerCase() : '#555555' }; }
        if (extended.data_bar !== null) { look.bar = { color: typeof extended.data_bar.positive_color === 'string' ? extended.data_bar.positive_color.toLowerCase() : BAR_COLOUR, value: Math.max(0, Math.min(1, extended.data_bar.value)) }; }
        if (Object.keys(look).length > 0) { looks.set(key, look); }
      }
    }
  }
  return looks;
}

/** A colour of IronCalc's as #rrggbb: one of the file's theme is worked out. */
export type ResolveColour = (color: Color) => string | undefined;

/** A colour that names itself; one of a theme has no words without its file. */
const ownColour: ResolveColour = (color) => typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : undefined;

/** A rule style from a differential format. */
function styleOf(dxf: Dxf, hexOf: ResolveColour): RuleStyle {
  const fill = hexOf(dxf.fill?.color);
  const color = hexOf(dxf.font?.color);
  return { ...(fill === undefined ? {} : { fill }), ...(color === undefined ? {} : { color }), ...(dxf.font?.b === true ? { bold: true } : {}) };
}

/** A value of a compare rule read back (a number when it is one, text without its quotes, else a formula). */
function valueOf(formula: string): number | string {
  const text = formula.trim();
  if (/^[-+]?\d+(?:\.\d+)?$/.test(text)) { return Number(text); }
  const quoted = /^"((?:[^"]|"")*)"$/.exec(text);
  return quoted === null ? `=${text}` : (quoted[1] ?? '').replace(/""/g, '"');
}

/** IronCalc's rule as ours, or undefined when we have no such rule. */
export function sheetRuleOf(rule: CfRule, dxf: Dxf, hexOf: ResolveColour = ownColour): SheetRule | undefined {
  const style = styleOf(dxf, hexOf);
  switch (rule.type) {
    case 'ColorScale': {
      const colors = rule.thresholds.map((each) => hexOf(each.color)).filter((each): each is string => each !== undefined);
      if (colors.length === 2) { return { kind: 'scale', colors: [colors[0] ?? '', colors[1] ?? ''] }; }
      if (colors.length === 3) { return { kind: 'scale', colors: [colors[0] ?? '', colors[1] ?? '', colors[2] ?? ''] }; }
      return undefined;
    }
    case 'DataBar': { const color = hexOf(rule.positive_color); return { kind: 'bar', ...(color === undefined ? {} : { color }) }; }
    case 'IconSet': {
      const icon = rule.thresholds[rule.thresholds.length - 1]?.icon;
      return { kind: 'icons', set: icon === 'Star' ? 'stars' : icon === 'Flag' ? 'flags' : icon === 'Circle' ? 'traffic' : 'arrows' };
    }
    case 'CellIs': {
      const op = COMPARE_OPS.find((each) => OPERATORS[each] === rule.operator);
      if (op === undefined) { return undefined; }
      return { kind: 'compare', op, value: valueOf(rule.formula), ...(op === 'between' && rule.formula2 !== null ? { value2: valueOf(rule.formula2) } : {}), style };
    }
    case 'Text': return rule.operator === 'Contains' ? { kind: 'text', contains: rule.value, style } : undefined;
    case 'Top10': return { kind: 'top', count: rule.rank, ...(rule.percent ? { percent: true } : {}), style };
    case 'Bottom10': return { kind: 'bottom', count: rule.rank, ...(rule.percent ? { percent: true } : {}), style };
    case 'DuplicateValues': return { kind: 'duplicates', style };
    case 'Blanks': return { kind: 'blanks', style };
    case 'Errors': return { kind: 'errors', style };
    case 'AboveAverage': return { kind: 'above-average', style };
    case 'BelowAverage': return { kind: 'below-average', style };
    case 'Formula': return { kind: 'formula', formula: `=${rule.formula.replace(/^=/, '')}`, style };
    case 'TimePeriod': case 'UniqueValues': case 'NotBlanks': case 'NoErrors': case 'IconRating': return undefined;
  }
}

/** A sheet's rules read back from a model of a file (highest priority first), and those we have no rule for. */
export function readRules(user: UserModel, index: number, resolve: ResolveColour): { rules: SheetRuleEntry[]; lost: Array<{ kind: string; range: string }> } {
  const rules: SheetRuleEntry[] = [];
  const lost: Array<{ kind: string; range: string }> = [];
  // IronCalc numbers priority the other way round from the file (its highest number is the rule on top)
  const list = [...user.getConditionalFormattingList(index)].sort((x, y) => y.priority - x.priority);
  for (const view of list) {
    const dxf = 'format' in view.cf_rule || view.cf_rule.type === 'ColorScale' || view.cf_rule.type === 'DataBar' || view.cf_rule.type === 'IconSet' || view.cf_rule.type === 'IconRating' ? {} : safeDxf(user, index, view.index);
    const rule = sheetRuleOf(view.cf_rule, dxf, resolve);
    // one rule of the file may be on several ranges: each gets it
    const ranges = view.range.split(/\s+/).filter((range) => parseRange(range) !== undefined);
    if (rule === undefined || ranges.length === 0) { lost.push({ kind: view.cf_rule.type, range: view.range }); continue; }
    rules.push(...ranges.map((range) => ({ range, rule })));
  }
  return { rules, lost };
}

/** A rule's differential format, or none when it can't be read. */
function safeDxf(user: UserModel, sheet: number, index: number): Dxf {
  try {
    return user.getDxfForConditionalFormatting(sheet, index);
  } catch {
    return {};
  }
}
