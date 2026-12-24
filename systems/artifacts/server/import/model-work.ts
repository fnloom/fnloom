/**
 * Model work on a document: which model does it, whether it costs more than the admin lets it without asking (the
 * person is asked with a proposed run then, as the images system does), and its result in lines for the report. The
 * impl saves what comes out.
 */
import { formatCost, jsonOf, ResourceUri } from '@fnloom/core';
import type { FnCtx, FnTypes, Proposals, Resources } from '@fnloom/sdk';
import type { HarnessAi } from '@fnloom/sdk/server';
import type { WaitingValue } from '../../shared/index.ts';
import { smallPage } from './offload.ts';
import { ReportBuilder, reportLines, type ImportReport } from './report.ts';
import { readScans, scansIn, scanTokens } from './scans.ts';
import { askerOf, costOf, costWords, roleModel, spendPreview, type Ask, type RoleModel, type SpendApprovals, type Tokens } from './spend.ts';
import { partsOf, tidy, tidyTokens } from './tidy.ts';

/** The fns that do model work by themselves; `artifacts/import` does the same after its file is read. */
export type WorkFn = 'doc_read_scans' | 'doc_tidy';

/** What model work needs of a run. */
export type WorkCtx = Pick<FnCtx<FnTypes>, 'signal' | 'run' | 'log'> & Proposals & { readonly resources: Pick<Resources, 'bytes' | 'stat'>; readonly ai: () => Promise<HarnessAi> };

export interface WorkOptions {
  readonly id: string;
  readonly spend: SpendApprovals;
  /** The cost over which the person is asked first, in US dollars. */
  readonly askOver: number;
  /** What this run has spent already. */
  readonly spent?: number;
  readonly progress: (part: number, message: string) => void;
}

/** What model work gave: the source it made (undefined when nothing changed), its cost, and what to say of it. */
export interface Work {
  readonly source?: string;
  readonly cost: number;
  readonly report: ImportReport;
  readonly waiting?: WaitingValue;
}

/** The most of a page's pictures in one message, in bytes: a system's message to the hub may be 4 MB, and base64 adds a third. */
const MOST_SENT = 2_500_000;
const pages = (count: number) => `${String(count)} scanned page${count === 1 ? '' : 's'}`;

/** A model ready to be asked, or why it isn't. */
type Ready = { readonly ask: Ask; readonly model: RoleModel; readonly cap: number } | { readonly waiting: WaitingValue } | { readonly over: number | undefined; readonly model: RoleModel } | { readonly missing: true };

/**
 * The model for some work, when its estimate is within the limit or the person agreed to this run. Over it, a run of
 * `fn` is proposed to them, or (`quiet`) nothing is asked and what it would cost is given.
 */
async function ready(ctx: WorkCtx, options: WorkOptions, work: { readonly fn: WorkFn; readonly what: string; readonly role: 'ocr' | 'chat'; readonly tokens: Tokens; readonly quiet?: boolean }): Promise<Ready> {
  const ai = await ctx.ai();
  const model = roleModel(ai, work.role);
  if (model === undefined) { return { missing: true }; }
  const ask = askerOf(ai, model, ctx.signal);
  const agreed = options.spend.agreed(ctx.run.id);
  // a person agreed to an estimate, so it may run over by as much again and no further
  if (agreed !== undefined) { return { ask, model, cap: agreed === 0 ? Number.POSITIVE_INFINITY : Math.max(options.askOver, agreed * 2) }; }
  const cost = costOf(model, work.tokens);
  const limit = options.askOver;
  if (limit > 0 && cost !== undefined && cost + (options.spent ?? 0) <= limit) { return { ask, model, cap: limit - (options.spent ?? 0) }; }
  if (work.quiet === true) { return { over: cost, model }; }
  const proposed = await ctx.propose(work.fn, jsonOf({ id: options.id }), { preview: spendPreview(work.what, model, cost, limit), approver: 'person', ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }) });
  options.spend.proposed(proposed.run, cost ?? 0);
  ctx.log.info('artifacts.spend.asked', { run: proposed.run, fn: work.fn, cost: cost ?? null, limit });
  return { waiting: {
    run: proposed.run, ...(cost === undefined ? {} : { cost }),
    says: `${work.what} with ${model.name} ${costWords(cost)}${cost === undefined ? '' : `, over the ${formatCost(limit)} an admin set for asking first`}, so it waits for the person to agree. Tell them what it will cost and end your turn; once they agree it runs, and the document has the result as a new version.`,
  } };
}

/** A page's pictures as data urls, made smaller when they are too much for one message. */
async function picturesOf(ctx: WorkCtx, uris: readonly string[]): Promise<string[]> {
  const files = await Promise.all(uris.map((uri) => ctx.resources.bytes(ResourceUri.parse(uri))));
  const small = files.reduce((sum, file) => sum + file.length, 0) > MOST_SENT ? await Promise.all(files.map(async (file) => await smallPage(file) ?? file)) : files;
  if (small.reduce((sum, file) => sum + file.length, 0) > MOST_SENT) { throw new Error('its picture is too large to send to a model'); }
  return small.map((file) => `data:${file[0] === 0xff ? 'image/jpeg' : 'image/png'};base64,${Buffer.from(file).toString('base64')}`);
}

/** Read the scanned pages of a document's source. */
export async function readScansOf(ctx: WorkCtx, source: string, options: WorkOptions): Promise<Work> {
  const report = new ReportBuilder();
  const scans = scansIn(source);
  if (scans.length === 0) { return { cost: 0, report: report.done() }; }
  const where = scans.map((scan) => `page ${String(scan.page)}`);
  const model = await ready(ctx, options, { fn: 'doc_read_scans', what: `Read the text of ${pages(scans.length)}`, role: 'ocr', tokens: scanTokens(scans.length) });
  if ('missing' in model) {
    report.add('dropped', 'scan', { count: scans.length, how: 'kept as pictures, so their words can\'t be searched or edited: no model is set to read text in images. An admin picks one in Settings, Models, "Text in images"; the agent can read these pages after that', where });
    return { cost: 0, report: report.done() };
  }
  if ('waiting' in model || 'over' in model) {
    report.add('approximated', 'scan', { count: scans.length, how: 'pictures until you agree to the cost of reading their text', where });
    return { cost: 0, report: report.done(), ...('waiting' in model ? { waiting: model.waiting } : {}) };
  }
  options.progress(0, `Reading ${pages(scans.length)}`);
  const read = await readScans(source, {
    ask: model.ask, cap: model.cap, signal: ctx.signal, pictures: (uris) => picturesOf(ctx, uris),
    progress: (done, of) => { options.progress(done / of, `Read ${String(done)} of ${pages(of)}`); },
  });
  const named = (list: readonly number[]) => list.map((page) => `page ${String(page)}`);
  report.add('approximated', 'scan', { count: read.read.length, how: `text read by ${model.model.name} for ${formatCost(read.cost)}: check names, numbers and dates against the pictures, which the version before this one has`, where: named(read.read) });
  report.add('kept', 'scan', { count: read.wordless.length, how: 'without words, as pictures', where: named(read.wordless) });
  for (const { page, why } of read.left) { report.add('dropped', 'scan', { how: read.read.includes(page) ? why : `still a picture, its text not read: ${why}`, where: `page ${String(page)}` }); }
  return { ...(read.read.length === 0 ? {} : { source: read.source }), cost: read.cost, report: report.done() };
}

/** Tidy a document's source. `auto`: it isn't asked for, so when it costs too much or no model is there it is only said. */
export async function tidyOf(ctx: WorkCtx, source: string, options: WorkOptions, auto = false): Promise<Work> {
  const report = new ReportBuilder();
  const count = partsOf(source).length;
  if (count === 0) { return { cost: 0, report: report.done() }; }
  const model = await ready(ctx, options, { fn: 'doc_tidy', what: 'Tidy the document\'s structure', role: 'chat', tokens: tidyTokens(source), quiet: auto });
  if ('missing' in model) {
    if (!auto) { report.add('dropped', 'stretch', { count, how: 'not tidied: no chat model is set' }); }
    return { cost: 0, report: report.done() };
  }
  if ('over' in model) {
    report.add('approximated', 'stretch', { count, how: `with little structure: having ${model.model.name} tidy ${count === 1 ? 'it' : 'them'} ${costWords(model.over)}, so it wasn't done by itself (artifacts/doc_tidy does it)` });
    return { cost: 0, report: report.done() };
  }
  if ('waiting' in model) {
    report.add('approximated', 'stretch', { count, how: 'not tidied until you agree to the cost' });
    return { cost: 0, report: report.done(), waiting: model.waiting };
  }
  options.progress(0, 'Tidying the document');
  const done = await tidy(source, { ask: model.ask, cap: model.cap, signal: ctx.signal, progress: (at, of) => { options.progress(at / of, `Tidied ${String(at)} of ${String(of)} parts`); } });
  report.add('approximated', 'stretch', { count: done.changed, how: `tidied by ${model.model.name}, no word changed; as it was read is the version before this one` });
  report.add('kept', 'stretch', { count: done.parts - done.changed - done.refused - done.skipped, how: 'looked at for tidying and right already' });
  report.add('kept', 'stretch', { count: done.refused, how: 'as read: the tidied text came back changed or not at all, so it wasn\'t used' });
  report.add('kept', 'stretch', { count: done.skipped, how: 'as read: the cost of tidying reached its limit' });
  report.add('kept', 'spending', { how: `tidying cost ${formatCost(done.cost)}` });
  return { ...(done.changed === 0 ? {} : { source: done.source }), cost: done.cost, report: report.done() };
}

/** What work did, as lines. */
export function notesOf(work: Work): string[] {
  const lines = reportLines(work.report);
  return [...lines.dropped, ...lines.approximated, ...lines.kept];
}

/** Reports one after another as one. */
export function merged(...reports: readonly ImportReport[]): ImportReport {
  return new ReportBuilder({ items: reports.flatMap((report) => report.items) }).done();
}
