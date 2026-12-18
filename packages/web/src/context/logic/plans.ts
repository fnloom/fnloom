/**
 * How the app draws a plan (`hub/plan`): the outline (each question once, in the tree's order, indented under the
 * option that raised it first; later appearances point back to it), the graph (questions in layers by level, edges
 * from a question to the questions its options raise, labelled with the option), the words a card and a row say, and
 * the Staged tab's sections and the approval it sends (`hub/plan_approve`).
 */
import {
  countsLine, PLAN_STOP_WORDS, planAnswered, settlePlan, type ContextPlan, type PlanApproveArgs, type PlanApproveChoice, type PlanApproveResult, type PlanCounts, type PlanQuestion,
  type PlanStaged, type PlanStagedState, type Provenance, type QualifiedName, type RunId, type StagedClass,
} from '@fnloom/core';

export { countsLine } from '@fnloom/core';

/** One row of the outline: a question, how deep it sits, and the option above it that raised it. */
export interface OutlineRow {
  readonly question: PlanQuestion;
  /** How far it is indented (0 for a first question). */
  readonly indent: number;
  /** The option of the question above that raised it here. */
  readonly via?: string;
  /** Still in play (not ruled out). */
  readonly live: boolean;
  /** It is shown in full further up: this row only points back to it. */
  readonly repeat: boolean;
  /** A first question that options further down also raise: those options, each with its question, as links. */
  readonly alsoRaisedBy?: readonly { readonly question: PlanQuestion; readonly via: string }[];
}

/**
 * The outline's rows: a walk from the first questions down every option, each question in full once. A first question
 * always sits at the top level, with the other first questions, even when an option further down raises it too (it
 * stays in play whatever is picked there): that option is only named on its row ("also raised by").
 */
export function outlineRows(plan: Pick<ContextPlan, 'roots' | 'questions'>): OutlineRow[] {
  const byName = new Map(plan.questions.map((question) => [question.name, question]));
  const settled = settlePlan(plan);
  const roots = new Set(plan.roots.filter((root) => byName.has(root)));
  const raisers = new Map<QualifiedName, { question: PlanQuestion; via: string }[]>();
  for (const question of plan.questions) for (const option of question.options) for (const raised of option.raises) {
    if (roots.has(raised)) raisers.set(raised, [...(raisers.get(raised) ?? []), { question, via: option.label }]);
  }
  const seen = new Set<QualifiedName>();
  const rows: OutlineRow[] = [];
  const walk = (name: QualifiedName, indent: number, via: string | undefined): void => {
    const question = byName.get(name);
    if (question === undefined) return;
    const live = settled.get(name)?.live === true;
    const repeat = seen.has(name);
    const also = indent === 0 && !repeat ? raisers.get(name) : undefined;
    rows.push({ question, indent, ...(via === undefined ? {} : { via }), live, repeat, ...(also === undefined ? {} : { alsoRaisedBy: also }) });
    if (repeat) return;
    seen.add(name);
    // a first question an option raises is drawn with the first questions, not under the option
    for (const option of question.options) for (const child of option.raises) if (!roots.has(child)) walk(child, indent + 1, option.label);
  };
  for (const root of plan.roots) walk(root, 0, undefined);
  // anything the walk didn't reach (a plan being re-planned) still shows, at the end
  for (const question of plan.questions) if (!seen.has(question.name)) walk(question.name, 0, undefined);
  return rows;
}

/**
 * What the outline draws: a question's row, or one collapsed row for the questions a pick ruled out under a question
 * (every question under its options that weren't picked, with the ones under those). Grouped, a long answered plan
 * doesn't keep showing questions that no longer apply in full.
 */
export type OutlineItem =
  | { readonly kind: 'row'; readonly row: OutlineRow }
  | {
    readonly kind: 'ruled-out';
    /** The question whose pick ruled them out. */
    readonly by: PlanQuestion;
    /** The labels of its picked options. */
    readonly picks: readonly string[];
    /** How far the group is indented: under the question that ruled them out. */
    readonly indent: number;
    /** The ruled-out rows, in the tree's order (their indents as in the outline). */
    readonly rows: readonly OutlineRow[];
    /** How many questions it holds (each once; a row that only points back isn't counted). */
    readonly count: number;
  };

/**
 * The outline's rows with the questions a pick ruled out gathered: under each answered question, the subtrees of the
 * options it didn't pick become one ruled-out group, drawn after the questions its picks keep in play. Everything else
 * keeps the tree's order. A question ruled out some other way (marked as not applying, or a first question) stays a row.
 */
export function outlineItems(rows: readonly OutlineRow[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  /** The row at `start` and everything under it, into `into`; the index after its subtree. */
  const take = (start: number, into: OutlineItem[]): number => {
    const row = rows[start];
    if (row === undefined) return start + 1;
    into.push({ kind: 'row', row });
    const groups = row.live && !row.repeat && row.question.picked.length > 0;
    const ruled: OutlineRow[] = [];
    let at = start + 1;
    while (at < rows.length && (rows[at]?.indent ?? 0) > row.indent) {
      const child = rows[at];
      if (groups && child !== undefined && !child.live) {
        // the child and everything under it go to the group
        let end = at + 1;
        while (end < rows.length && (rows[end]?.indent ?? 0) > child.indent) end += 1;
        ruled.push(...rows.slice(at, end));
        at = end;
      } else at = take(at, into);
    }
    if (ruled.length > 0) {
      const picks = row.question.options.filter((option) => row.question.picked.includes(option.id)).map((option) => option.label);
      into.push({ kind: 'ruled-out', by: row.question, picks, indent: row.indent + 1, rows: ruled, count: ruled.filter((one) => !one.repeat).length });
    }
    return at;
  };
  for (let at = 0; at < rows.length;) at = take(at, items);
  return items;
}

/** A ruled-out group's line: "4 questions ruled out by your pick “Mixed”". */
export function ruledOutLine(count: number, picks: readonly string[]): string {
  const questions = count === 1 ? '1 question' : `${count} questions`;
  if (picks.length === 0) return `${questions} ruled out by your answer`;
  const quoted = picks.map((pick) => `“${pick}”`);
  const named = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
  return `${questions} ruled out by your ${picks.length === 1 ? 'pick' : 'picks'} ${named}`;
}

/** What a question's status says on its row. */
export function questionState(question: PlanQuestion, live: boolean): { readonly label: string; readonly tone: 'ok' | 'accent' | 'neutral' | 'warn' } {
  if (!live || question.status === 'not_applicable') return { label: 'Ruled out', tone: 'neutral' };
  if (question.known === true) return { label: 'Answered in context', tone: 'ok' };
  if (planAnswered(question)) return { label: 'Answered', tone: 'ok' };
  if (question.status === 'hidden') return { label: 'Hidden', tone: 'warn' };
  return question.planned ? { label: 'Open', tone: 'accent' } : { label: 'No options yet', tone: 'warn' };
}

/** Who answers a question, in words. */
export const ASKED_BY_WORDS: Readonly<Record<string, string>> = { person: 'For you', system: 'For the system', research: 'To research' };

/** The line under a plan's description: its counts, and why it stopped when a limit stopped it. */
export function planLine(plan: Pick<ContextPlan, 'counts' | 'stop'>): string {
  return plan.stop === 'complete' ? countsLine(plan.counts) : `${countsLine(plan.counts)} · ${PLAN_STOP_WORDS[plan.stop]}`;
}

/** The counts as short facts for a list row. */
export function countsFacts(counts: PlanCounts): string[] {
  return [`${counts.answered} answered`, `${counts.open} open`, `${counts.decide} to decide now`, ...(counts.ruledOut > 0 ? [`${counts.ruledOut} ruled out`] : [])];
}

/** A file name for a plan's markdown export. */
export function exportName(description: string): string {
  const slug = description.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'plan';
  return `plan-${slug}.md`;
}

// ─── The graph ────────────────────────────────────────────────────────────────

/** A node of the plan graph, placed. */
export interface GraphNode {
  readonly name: QualifiedName;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly state: 'answered' | 'open' | 'out' | 'unplanned';
  /** The picked options' labels, for an answered question. */
  readonly picked: string;
}

/** A box in the graph's units: its top left corner and its size. */
export interface GraphBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where an edge's label is drawn: its lines in a box on the edge that overlaps no other label and no question. */
export interface EdgeLabel extends GraphBox {
  readonly lines: readonly string[];
}

/** An edge of the plan graph: from a question to one its option raises. */
export interface GraphEdge {
  readonly from: QualifiedName;
  readonly to: QualifiedName;
  readonly label: string;
  /** The option is picked (drawn strong), not picked while the question is answered (drawn faint), or undecided. */
  readonly state: 'picked' | 'not' | 'open';
  /** Its SVG path, from the bottom of its question to the top of the one raised. */
  readonly path: string;
  /** Its label on the edge, when there is room for it. */
  readonly placed?: EdgeLabel;
  /** Without room: a number on the edge (`marker`), the label in the legend under the graph. */
  readonly marker?: { readonly n: number; readonly x: number; readonly y: number };
}

/** The graph's size and parts. */
/**
 * Where a graph wider than its box opens (its scroll from the left): centred, since every level is centred in the
 * graph, so a phone sees the middle of the first questions and the levels under them rather than the top left corner
 * of the widest row with the edges off to the right. Its top stays at the first questions.
 */
export function graphOpening(width: number, viewport: number): number {
  return Math.max(0, Math.round((width - viewport) / 2));
}

export interface PlanGraphLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  /** The labels drawn as numbers on their edges, in number order. */
  readonly legend: ReadonlyArray<{ readonly n: number; readonly label: string; readonly state: GraphEdge['state'] }>;
}

/** A node's box, in the graph's units. */
export const NODE_W = 200;
export const NODE_H = 64;
const GAP_X = 28;
const GAP_Y = 72;
/** How much a band between two levels grows when its labels don't fit, and the most it grows to. */
const GAP_STEP = 36;
const GAP_MAX = GAP_Y + GAP_STEP * 5;
const PAD = 16;
/** Edge labels: characters per line (two lines at most), a line's height, and a character's width at 11px. */
const LABEL_WRAP = 24;
export const LABEL_LINE = 13;
const LABEL_CHAR = 6.4;
const LABEL_PAD = 4;
/** A numbered marker's box (the label goes to the legend). */
const MARKER_W = 20;
const MARKER_H = 16;
/** Where along its edge a label may sit, the preferred first: most of the way down, then nearer the middle and the ends. */
const ALONG = [0.62, 0.5, 0.74, 0.4, 0.84, 0.3, 0.9, 0.22];

/** An edge's curve: from the bottom middle of `from` to the top middle of `to`. */
interface Curve { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly bend: number }

function curveOf(from: GraphNode, to: GraphNode): Curve {
  const y1 = from.y + NODE_H;
  return { x1: from.x + NODE_W / 2, y1, x2: to.x + NODE_W / 2, y2: to.y, bend: Math.max(30, Math.abs(to.y - y1) / 2) };
}

/** A point `t` (0 to 1) along a curve (a cubic Bézier: down from `from`, into `to` from above). */
function pointOn(curve: Curve, t: number): { x: number; y: number } {
  const { x1, y1, x2, y2, bend } = curve;
  const u = 1 - t;
  const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return { x: a * x1 + b * x1 + c * x2 + d * x2, y: a * y1 + b * (y1 + bend) + c * (y2 - bend) + d * y2 };
}

/** Whether two boxes overlap. */
export function overlaps(one: GraphBox, other: GraphBox): boolean {
  return one.x < other.x + other.width && other.x < one.x + one.width && one.y < other.y + other.height && other.y < one.y + one.height;
}

/** The first spot along a curve where a box of this size overlaps nothing taken and stays inside the graph. */
function freeSpot(curve: Curve, width: number, height: number, taken: readonly GraphBox[], bounds: { width: number; height: number }): GraphBox | undefined {
  for (const t of ALONG) {
    const at = pointOn(curve, t);
    // centred on the curve, else beside it (still touching it), so labels of one question's options can part
    for (const dx of [0, -width / 2 - 2, width / 2 + 2]) {
      const box = { x: at.x + dx - width / 2, y: at.y - height / 2, width, height };
      if (box.x < 0 || box.y < 0 || box.x + box.width > bounds.width || box.y + box.height > bounds.height) continue;
      if (!taken.some((other) => overlaps(box, other))) return box;
    }
  }
  return undefined;
}

/**
 * Lay a plan out in layers by level, each layer in the outline's order, and place every edge label where it overlaps
 * no other label and no question. Labels go on their edge, wrapped to two lines; where a band between two levels has
 * no room left, the band grows; where it can't grow enough, the edge gets a number and its label goes to the legend.
 */
export function planGraph(plan: Pick<ContextPlan, 'roots' | 'questions'>): PlanGraphLayout {
  const settled = settlePlan(plan);
  const order = outlineRows(plan).filter((row) => !row.repeat).map((row) => row.question);
  const layers = new Map<number, PlanQuestion[]>();
  for (const question of order) layers.set(question.depth, [...(layers.get(question.depth) ?? []), question]);
  const depths = [...layers.keys()].sort((a, b) => a - b);
  const widest = Math.max(1, ...[...layers.values()].map((layer) => layer.length));
  const width = PAD * 2 + widest * NODE_W + (widest - 1) * GAP_X;
  // one edge per question and question it leads to; several options leading to the same one share it, labels joined
  const joined = new Map<string, { from: QualifiedName; to: QualifiedName; label: string; state: GraphEdge['state'] }>();
  for (const question of plan.questions) for (const option of question.options) for (const to of option.raises) {
    const state: GraphEdge['state'] = question.picked.includes(option.id) ? 'picked' : question.picked.length > 0 ? 'not' : 'open';
    const key = `${question.name} ${to}`;
    const before = joined.get(key);
    joined.set(key, before === undefined ? { from: question.name, to, label: option.label, state }
      : { from: question.name, to, label: `${before.label} / ${option.label}`, state: before.state === 'picked' || state === 'picked' ? 'picked' : before.state === 'open' || state === 'open' ? 'open' : 'not' });
  }
  const wanted = [...joined.values()];
  // the picked options' labels get the best spots, then the undecided ones, then the rest
  const rank: Readonly<Record<GraphEdge['state'], number>> = { picked: 0, open: 1, not: 2 };
  const placing = [...wanted].sort((a, b) => rank[a.state] - rank[b.state]);
  const gaps = depths.slice(1).map(() => GAP_Y);
  for (;;) {
    const rowOf = new Map<QualifiedName, number>();
    const nodes: GraphNode[] = [];
    let top = PAD;
    depths.forEach((depth, row) => {
      const layer = layers.get(depth) ?? [];
      const used = layer.length * NODE_W + (layer.length - 1) * GAP_X;
      const start = (width - used) / 2;
      layer.forEach((question, column) => {
        const live = settled.get(question.name)?.live === true;
        const state = !live ? 'out' : planAnswered(question) ? 'answered' : question.planned ? 'open' : 'unplanned';
        const picked = question.options.filter((option) => question.picked.includes(option.id)).map((option) => option.label).join(', ');
        nodes.push({ name: question.name, label: question.question, x: start + column * (NODE_W + GAP_X), y: top, state, picked });
        rowOf.set(question.name, row);
      });
      top += NODE_H + (gaps[row] ?? 0);
    });
    const height = top - (gaps[depths.length - 1] ?? 0) + PAD;
    const bounds = { width, height };
    const byName = new Map(nodes.map((node) => [node.name, node]));
    const taken: GraphBox[] = nodes.map((node) => ({ x: node.x - 4, y: node.y - 4, width: NODE_W + 8, height: NODE_H + 8 }));
    const placed = new Map<string, EdgeLabel>();
    const crowded = new Set<number>();
    const left: typeof placing = [];
    for (const edge of placing) {
      const from = byName.get(edge.from);
      const to = byName.get(edge.to);
      if (from === undefined || to === undefined) continue;
      const lines = wrapLabel(edge.label, LABEL_WRAP, 2);
      const box = freeSpot(curveOf(from, to), Math.max(...lines.map((line) => line.length)) * LABEL_CHAR + LABEL_PAD * 2, lines.length * LABEL_LINE + LABEL_PAD, taken, bounds);
      if (box === undefined) { left.push(edge); crowded.add(rowOf.get(edge.from) ?? 0); continue; }
      taken.push(box);
      placed.set(`${edge.from} ${edge.to}`, { ...box, lines });
    }
    // no room: grow the bands below the questions whose labels didn't fit, and lay it out again
    let grew = false;
    for (const row of crowded) {
      const gap = gaps[row];
      if (gap !== undefined && gap < GAP_MAX) { gaps[row] = Math.min(GAP_MAX, gap + GAP_STEP); grew = true; }
    }
    if (left.length > 0 && grew) continue;
    // what still doesn't fit is numbered on its edge, its label in the legend
    const markers = new Map<string, { n: number; x: number; y: number }>();
    const legend: Array<PlanGraphLayout['legend'][number]> = [];
    for (const edge of left) {
      const from = byName.get(edge.from);
      const to = byName.get(edge.to);
      if (from === undefined || to === undefined) continue;
      const curve = curveOf(from, to);
      const box = freeSpot(curve, MARKER_W, MARKER_H, taken, bounds);
      const at = box === undefined ? pointOn(curve, 0.5) : { x: box.x + MARKER_W / 2, y: box.y + MARKER_H / 2 };
      const n = legend.length + 1;
      if (box !== undefined) taken.push(box);
      markers.set(`${edge.from} ${edge.to}`, { n, x: at.x, y: at.y });
      legend.push({ n, label: edge.label, state: edge.state });
    }
    const edges = wanted.flatMap((edge): GraphEdge[] => {
      const from = byName.get(edge.from);
      const to = byName.get(edge.to);
      if (from === undefined || to === undefined) return [];
      const { x1, y1, x2, y2, bend } = curveOf(from, to);
      const key = `${edge.from} ${edge.to}`;
      const label = placed.get(key);
      const marker = markers.get(key);
      return [{
        ...edge, path: `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`,
        ...(label === undefined ? {} : { placed: label }), ...(marker === undefined ? {} : { marker }),
      }];
    });
    return { width, height, nodes, edges, legend };
  }
}

/** A label cut to fit a node's lines. */
export function clipLabel(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A label in lines of at most `width` characters, at most `lines` of them. */
export function wrapLabel(text: string, width: number, lines: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= width) line = `${line} ${word}`;
    else { out.push(line); line = word; }
  }
  if (line !== '') out.push(line);
  if (out.length <= lines) return out;
  const kept = out.slice(0, lines);
  kept[lines - 1] = clipLabel(`${kept[lines - 1] ?? ''} ${out.slice(lines).join(' ')}`, width);
  return kept;
}

// ─── Staged context (a plan's research) and approving it ─────────────────────

/** The staged classes in the order the Staged tab lists them, with each section's heading and what it means. */
export const STAGED_SECTIONS: ReadonlyArray<{ readonly kind: StagedClass; readonly title: string; readonly hint: string }> = [
  { kind: 'new', title: 'New', hint: 'Not in context yet.' },
  { kind: 'updates', title: 'Updates', hint: 'Newer or more detailed than an item context has.' },
  { kind: 'conflicts', title: 'Conflicts', hint: 'Disagrees with an item context has.' },
  { kind: 'duplicate', title: 'Duplicates', hint: 'Context knows this already.' },
];

/** What a staged item turned into, in words. */
export const STAGED_STATE_WORDS: Readonly<Record<PlanStagedState, string>> = {
  staged: 'Waiting', added: 'Added', pending_group: 'Waits for a manager', kept_old: 'Kept the existing item', discarded: 'Discarded',
  replaced_old: 'Replaced the existing item', kept_both: 'Added beside the existing item',
};

/** The staged items still waiting, by class (sections with none left out). */
export function stagedSections(plan: { readonly staged: readonly PlanStaged[] }): Array<{ readonly kind: StagedClass; readonly title: string; readonly hint: string; readonly items: readonly PlanStaged[] }> {
  return STAGED_SECTIONS.map((section) => ({ ...section, items: plan.staged.filter((item) => item.state === 'staged' && item.class === section.kind) }))
    .filter((section) => section.items.length > 0);
}

/** The staged items already decided, newest decisions last. */
export function decidedStaged(plan: { readonly staged: readonly PlanStaged[] }): PlanStaged[] {
  return plan.staged.filter((item) => item.state !== 'staged');
}

/** How many staged items still wait. */
export function stagedWaiting(plan: { readonly staged: readonly PlanStaged[] }): number {
  return plan.staged.filter((item) => item.state === 'staged').length;
}

/** One source as a short chip: a page's host, a file's path and lines, a fn, an item, or a person. */
export function provenanceChip(source: Provenance): { readonly label: string; readonly title: string; readonly href?: string } {
  switch (source.type) {
    case 'url': {
      let host = source.url;
      try { host = new URL(source.url).host; } catch { /* the URL as it is */ }
      return { label: host, title: source.title ?? source.url, href: source.url };
    }
    case 'file': {
      const lines = source.lines === undefined ? '' : `:${String(source.lines[0])}-${String(source.lines[1])}`;
      const file = source.path.split('/').at(-1) ?? source.path;
      return { label: `${file}${lines}`, title: `${source.system}${source.instance === undefined ? '' : ` on ${source.instance}`}: ${source.path}${lines}` };
    }
    case 'fn': return { label: source.fn, title: `${source.fn} (run ${source.run})` };
    case 'context': return { label: source.name, title: `Context item ${source.name}` };
    case 'person': return { label: 'A person', title: `Said by ${source.by}` };
  }
}

/** The choices a staged item offers: for one that matched an existing item, keep old / use new / keep both. */
export const STAGED_CHOICE_OPTIONS: ReadonlyArray<{ readonly value: 'keep_old' | 'use_new' | 'keep_both'; readonly label: string }> = [
  { value: 'keep_old', label: 'Keep old' }, { value: 'use_new', label: 'Use new' }, { value: 'keep_both', label: 'Keep both' },
];

/** Whether an item asks for a choice about the existing item it matched (updates and conflicts). */
export function asksChoice(item: Pick<PlanStaged, 'class' | 'matches'>): boolean {
  return (item.class === 'updates' || item.class === 'conflicts') && item.matches.length > 0;
}

/**
 * The approval of the items ticked, each with its choice: an item that matched an existing one with the choice the
 * person made (keep old by default), a new one added, a duplicate ticked added beside what context has.
 */
export function approveSelected(run: RunId, plan: { readonly staged: readonly PlanStaged[] }, ticked: ReadonlySet<QualifiedName>, choices: ReadonlyMap<QualifiedName, PlanApproveChoice>, confirm: readonly QualifiedName[] = []): PlanApproveArgs {
  const items = plan.staged.filter((item) => item.state === 'staged' && ticked.has(item.name)).map((item) => {
    const choice = choices.get(item.name) ?? (asksChoice(item) ? 'keep_old' : item.class === 'duplicate' ? 'keep_both' : 'add');
    return { name: item.name, choice };
  });
  const confirmed = confirm.filter((name) => ticked.has(name));
  return { run, items, ...(confirmed.length === 0 ? {} : { confirm: confirmed }) };
}

/** The words of an approval's outcome, for a toast. */
export function approvedLine(result: Pick<PlanApproveResult, 'applied' | 'pending' | 'rechecked'>): string {
  const added = result.applied.filter((one) => one.state === 'added' || one.state === 'kept_both' || one.state === 'replaced_old').length;
  const held = result.rechecked.filter((one) => !one.applied).length;
  const parts = [`${String(added)} added`];
  const dropped = result.applied.length - added - result.pending.length;
  if (dropped > 0) parts.push(`${String(dropped)} not added`);
  if (result.pending.length > 0) parts.push(`${String(result.pending.length)} waiting for a manager`);
  if (held > 0) parts.push(`${String(held)} changed since staged: check and approve again`);
  return parts.join(' · ');
}

/**
 * What the plan's card says of its latest research: waiting for the person's approval on its card (a research
 * `hub/plan` started), running, or how it ended; empty when the plan has none.
 */
export function researchLine(plan: Pick<ContextPlan, 'research'>): string {
  const last = plan.research.at(-1);
  if (last === undefined) return '';
  switch (last.status) {
    case 'waiting': return 'Research is waiting for your approval: check what it reads on its card, change it if you like, then approve it.';
    case 'running': return 'Researching this plan…';
    case 'done': return last.summary === undefined || last.summary === '' ? 'Research is done.' : `Research is done: ${last.summary}`;
    case 'failed': return `Research failed${last.summary === undefined ? '.' : `: ${last.summary}`}`;
    case 'stopped': return `Research stopped${last.summary === undefined ? '.' : `: ${last.summary}`}`;
  }
}
