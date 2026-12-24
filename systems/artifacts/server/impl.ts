/**
 * The artifacts system's implementation. Artifacts are hub records (`artifacts/Artifact`, the person's own); every
 * write recomputes the search text and the check and saves with the version read (`expect`), and its undo puts the
 * record back as it was. Files are made by the pipeline and kept as hub resources, found again by their key instead of
 * being made twice. Sheets are normalized on every write (evaluated by IronCalc, what each cell shows written back);
 * decks get their slide ids. Shared copies (`artifacts/SharedArtifact`) are read like the person's own and changed
 * only by sharing again. What comes from outside (Mermaid's parser in its worker, uploads, the
 * widgets system, the web system's browser, resources) arrives through `ArtifactsDeps` and the run's deps.
 */
import { createTwoFilesPatch } from 'diff';
import { RecordId, ResourceRecord, ResourceUri, RecordVersionsPage, ResourceReadResult, isGinTypeDef, Json, jsonOf, type ContentRef, type InputProblem, type UndoOutcome } from '@fnloom/core';
import type { widgets } from '@fnloom/system-widgets';
import type { web } from '@fnloom/system-web';
import { IMAGE_LINK, type images } from '@fnloom/system-images';
import { z } from 'zod';
import { CallFailed, hub, parseValue, type Data, type FnCtx, type FnTypes, type Infer, type StoredRecord, type SystemImpl } from '@fnloom/sdk';
import { readWidgetFence, type WidgetEmbed } from '../shared/embeds.ts';
import {
  artifacts, CellInput, colNumber, type Area, formatsOf, isOfficeTemplate, readWorkbook, writeWorkbook, type ArtifactKind, type ArtifactValue, type ArtifactViewValue, type ArtifactsContract, type BeforeValue,
  type CheckResult, type ExportFormat, type LookPart, type SharedValue, type SlotInfo, type TemplateInfo, type TemplateValue, type WaitingValue, type Workbook, type WrittenValue,
} from '../shared/index.ts';
import { deckOutline, deckText, insertSlide, moveSlide, normalizeDeck, readSlide, removeSlide, replaceSlide, setDeckBrand, setDeckStyle, setSlideNotes, type DeckEdit } from './deck/index.ts';
import { editElements, pageOutline, pageText, readElements } from './page/index.ts';
import {
  addSheet, annotate, checkAssertions, checkSheet, clearRange, defineName, evaluate, evaluatedOf, fillRange, findRange, findSheet, formatRange, fromCsv, layoutSheet,
  normalizeSheet, outlineBook, rangeTable, readGrid, removeSheet, renameSheet, restructure, setCells, setChart, setFrozen, setHeights, setRule, setTableStyle, setValidation,
  setWidths, sheetRuleLooks, sheetText, sortRange, sourceOf, type Changed,
} from './sheet/index.ts';
import { CellFormat, SheetRule, SheetValidation } from '../shared/sheet-style.ts';

import { checkOf, checkSource } from './check.ts';
import { checkRenderers, effectiveSettings, machineDefaults } from './config-checks.ts';
import { applyEdits } from './edits.ts';
import { EvalMemory } from './eval/memory.ts';
import { roleChoices } from './eval/models.ts';
import { evaluateWithFns, lentFns, type FnsCtx } from './eval/fns.ts';
import { deckPieces, docPieces, putSections, putSlides, rewriteResult, rewriteStep, type Pieces, type PutBack } from './eval/rewrite.ts';
import { deckItems, docItems, type PageItems } from './eval/pages.ts';
import { askedOf, resultOf, SINGLE } from './eval/results.ts';
import { sheetItems, writeAnswers, type SheetItems } from './eval/sheet.ts';
import type { Asked } from './eval/types.ts';
import { evaluate as evaluateItems, summed, type EvalCtx, type EvalDone, type EvalSetup, type EvalWork } from './eval/work.ts';
import type { EvalArgsValue, EvalResultValue, RewriteResultValue } from '../shared/eval.ts';
import type { ArtifactsSettings } from './env.ts';
import type { ArtifactsConfigValue } from '../shared/config.ts';
import { documentWriter } from './import/document.ts';
import { deckWriter } from './import/deck.ts';
import { answerOf, checkSize, deckCharts, deckTree, documentTree, keepPictures, lookReport, normaliseMarkdown, planned, treeBook, treeFile, type Keeps } from './import/files.ts';
import { lettersReport } from './import/letters.ts';
import { importedSlots } from './import/slots.ts';
import { applyLook, isLookKind, lookTemplate, noLook, startWithLook } from './look.ts';
import { ImportRefused } from './import/limits.ts';
import { merged, notesOf, readScansOf, tidyOf, type Work, type WorkCtx, type WorkOptions } from './import/model-work.ts';
import { onlyScans } from './import/scans.ts';
import { readImport } from './import/offload.ts';
import type { CommentsMode, ImportReport } from './import/report.ts';
import { SpendApprovals } from './import/spend.ts';
import { looksPoor } from './import/tidy.ts';
import type { ChartBlock, ImportTree, Picture } from './import/tree.ts';
import type { ImportedSlots } from './import/writer.ts';
import { insertAfter, moveSection, outline, outlineDetails, readSection, replaceSection } from './markdown/ops.ts';
import { parseDoc, plainText, wordCount } from './markdown/parse.ts';
import { setDocStyle } from './markdown/style.ts';
import type { MermaidCheck } from './mermaid/check.ts';
import { diagramOutline, diagramText } from './mermaid/draw.ts';
import { toLiveHtml } from './markdown/html.ts';
import { placeholder } from './office-template.ts';
import { outputName, outputPath, outputUri, renderKey } from './outputs.ts';
import { copiesIn, filesNamed, filesSwapped, picturesAt } from './own-pictures.ts';
import { Recent } from './recent.ts';
import { coloredCode, makeFile, MIMES, mermaidPage, type Made, type Outside } from './pipeline.ts';
import { sansFonts } from './render/fonts.ts';
import type { MissingFonts } from './render/missing-fonts.ts';
import { checkValues, fill, sampled, slotsProblems, slotsUsed, templateProblems, unusedSlots } from './templates.ts';
import { detectSlots, slotTexts } from '../shared/slot-detect.ts';
import { SAMPLE_PICTURE, slotRows, slotTypes, TooManyRepeats } from '../shared/slots.ts';

const { Artifact, SharedArtifact } = artifacts.types;

/** A stored artifact: the person's own, or a shared copy. */
type AnyRecord = StoredRecord<ArtifactValue> | StoredRecord<SharedValue>;

/** Everything the implementation is built from. */
export interface ArtifactsDeps {
  readonly settings: ArtifactsSettings;
  /** Mermaid's parser. */
  readonly mermaid: { check(source: string): Promise<MermaidCheck> };
  /** Uploads a run's bytes to the hub. */
  readonly uploads: { upload(signal: AbortSignal, bytes: Uint8Array, mime: string): Promise<ContentRef> };
  /** The runs people were asked about for their cost (only in memory when left out). */
  readonly spend?: SpendApprovals;
  /** Whether Chinese, Japanese and Korean can be drawn here (not looked at when left out). */
  readonly fonts?: MissingFonts;
  /** A folder files read for an import may be kept in (`import/pdf-assets.ts`). */
  readonly cache?: string;
}

/** A record id from a fn's text arg; `undefined` when it can't be one. */
function recordId(text: string): RecordId | undefined {
  const parsed = RecordId.safeParse(text.trim());
  return parsed.success ? parsed.data : undefined;
}

/** Whether a record is a shared copy. */
function isShared(record: AnyRecord): record is StoredRecord<SharedValue> {
  return 'sharedFrom' in record.value;
}

/** An artifact as fns return it. */
export function viewOf(record: AnyRecord): ArtifactViewValue {
  const value = record.value;
  return {
    id: record.id, kind: value.kind, title: value.title, about: value.about, tags: value.tags, version: record.version, updatedAt: new Date(record.updatedAt),
    ...(value.chat === undefined ? {} : { chat: value.chat }), ...(value.madeBy === undefined ? {} : { madeBy: value.madeBy }),
    errors: value.errors, warnings: value.warnings, size: value.source.length,
    ...(isShared(record) ? { shared: { from: record.value.sharedFrom, by: record.value.sharedBy } } : {}),
    ...(value.template === undefined ? {} : {
      template: { uses: value.template.uses, ...(value.template.category === undefined ? {} : { category: value.template.category }), slots: slotTypes(value.template.slots).root.fields?.size ?? 0 },
    }),
    ...(value.madeFrom === undefined ? {} : { madeFrom: { template: value.madeFrom.template, version: value.madeFrom.version } }),
  };
}

/** A template as `templates` lists it. */
function templateInfo(template: TemplateValue): Infer<typeof TemplateInfo> {
  return {
    uses: template.uses, slots: slotRows(slotTypes(template.slots).root),
    ...(template.category === undefined ? {} : { category: template.category }), ...(template.guide === undefined ? {} : { guide: template.guide }),
  };
}

/** A source as it is kept: a sheet evaluated and written one row per line, a deck with every slide's id. */
export function prepared(kind: ArtifactKind, source: string): string {
  if (kind === 'sheet') { return normalizeSheet(source); }
  if (kind === 'deck') { return normalizeDeck(source); }
  return source;
}

/** What search reads of a source: a document's text without markup, a diagram's labels. */
export function searchText(kind: ArtifactKind, source: string): string {
  if (kind === 'diagram') { return diagramText(source); }
  if (kind === 'document') {
    const doc = parseDoc(source);
    const fences = doc.tree.children.filter((node) => node.type === 'code' && node.lang === 'widget').map((node) => {
      const read = node.type === 'code' ? readWidgetFence(node.value) : undefined;
      return read?.ok === true ? ('widget' in read.embed ? read.embed.widget : read.embed.title ?? '') : '';
    });
    return [plainText(doc.tree), ...fences].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (kind === 'sheet') {
    const read = readWorkbook(source);
    return read.ok ? sheetText(read.book) : source.slice(0, 20_000);
  }
  if (kind === 'deck') { return deckText(source); }
  return pageText(source);
}

/** A stored version's value, when it is one (an earlier version of the record's JSON). */
function valueOf(value: Json): ArtifactValue | undefined {
  try {
    return parseValue(Artifact, value);
  } catch {
    return undefined;
  }
}

/** An error's code, when it has one (the hub's refusals carry it). */
const Coded = z.object({ code: z.string() });

/** Whether a save failed because the record moved on past the version given. */
function movedOn(error: unknown): boolean {
  const code = Coded.safeParse(error).data?.code ?? (error instanceof CallFailed && error.error.class !== 'cancelled' ? error.error.code : undefined);
  return code === 'RECORD_MOVED_ON' || (error instanceof Error && error.message.includes('RECORD_MOVED_ON'));
}

/** The best matching section of a document for some words, and a snippet of it. */
export function bestSection(source: string, query: string): { section?: string; snippet: string } {
  const words = query.toLowerCase().split(/\W+/).filter((word) => word.length > 2);
  const doc = parseDoc(source);
  let best: { key: string; score: number; text: string } | undefined;
  for (const section of doc.sections) {
    const text = source.slice(section.start, section.ownEnd).toLowerCase();
    const score = words.reduce((sum, word) => sum + (text.split(word).length - 1), 0) + (words.some((word) => section.heading.toLowerCase().includes(word)) ? 3 : 0);
    if (score > 0 && (best === undefined || score > best.score)) { best = { key: section.key, score, text: source.slice(section.headingEnd, section.ownEnd) }; }
  }
  const text = (best?.text ?? source).replace(/\s+/g, ' ').trim();
  const at = Math.max(0, words.map((word) => text.toLowerCase().indexOf(word)).filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? 0);
  const start = Math.max(0, at - 60);
  const snippet = `${start > 0 ? '…' : ''}${text.slice(start, start + 220)}${start + 220 < text.length ? '…' : ''}`;
  return { ...(best === undefined ? {} : { section: best.key }), snippet };
}

/** Why an artifact can't be used as a template. */
function notTemplate(record: AnyRecord): string {
  return `"${record.value.title}" is not a template (artifacts/templates lists them): make a copy with artifacts/copy, or make it a template with artifacts/template_set.`;
}

/** A slots definition as the plain JSON a record keeps. */
function wireJson(slots: unknown): Json {
  return Json.parse(JSON.parse(JSON.stringify(slots)));
}

/** Put an artifact back as it was before a write: remove it if the write made it, else save it as it was. */
async function restore(data: Data, before: BeforeValue): Promise<UndoOutcome> {
  const id = recordId(before.id);
  for (const one of before.also ?? []) { const other = recordId(one); if (other !== undefined) { await data.remove(Artifact, other); } }
  if (before.value === null) {
    return id !== undefined && (await data.remove(Artifact, id)) ? { status: 'undone', summary: `Removed artifact ${before.id} again.` } : { status: 'gone' };
  }
  const exists = id === undefined ? undefined : await data.get(Artifact, id);
  await data.save(Artifact, before.value, exists === undefined ? {} : { id: exists.id });
  return { status: 'undone', summary: `Put "${before.value.title}" back as it was.` };
}

/** Put a shared copy back as it was before a share or unshare. */
async function restoreShared(data: Data, before: { id: string; value: SharedValue | null }): Promise<UndoOutcome> {
  const id = recordId(before.id);
  if (before.value === null) {
    return id !== undefined && (await data.remove(SharedArtifact, id)) ? { status: 'undone', summary: `Took shared artifact ${before.id} out of the shared library again.` } : { status: 'gone' };
  }
  const exists = id === undefined ? undefined : await data.get(SharedArtifact, id);
  await data.save(SharedArtifact, before.value, exists === undefined ? {} : { id: exists.id });
  return { status: 'undone', summary: `Put the shared "${before.value.title}" back as it was.` };
}

/** The parts of a run's ctx a shared write helper answers through: its data, and done or invalid with the fn's own outcome. */
/** What a write needs of a run: its data, and its run and emit for the events. */
type WriteCtx = { readonly data: Data } & Pick<FnCtx<FnTypes>, 'emit' | 'run'>;

/** What a write is, beyond a plain change: a new artifact imported or copied, or a revert to an older version. */
/** What keeping files as resources needs of a run. */
type KeepCtx = Pick<FnCtx<FnTypes>, 'signal' | 'log'> & { readonly fns: { importResource(args: { content: ContentRef; name: string; path?: string }): PromiseLike<unknown> } };

/** Where each picture's copy is, by the picture's own uri, for those that were kept (`kept`: by the copy's name). */
function copied(pictures: ReadonlyMap<string, Picture>, kept: ReadonlyMap<string, string>): Map<string, string> {
  return new Map([...pictures].flatMap(([uri, { id }]) => { const own = kept.get(id); return own === undefined ? [] : [[uri, own] as const]; }));
}

type WriteHow = 'import' | 'copy' | 'template' | { readonly revertedTo: number };

/** How long changes of one artifact in one run are told as one `artifact.changed` (ms). */
const CHANGED_EVERY = 30_000;

interface Answering<R, O> extends Pick<FnCtx<FnTypes>, 'emit' | 'run'> {
  readonly data: Data;
  done(result: R, options: { undo: BeforeValue }): O;
  invalid(problems: Array<{ path: string; message: string }>): O;
}

/** What a rewrite that changed nothing is saved as: not at all. */
const NOTHING_NEW = 'Nothing was changed.';

/** What doc_eval and deck_eval answer. */
type PagesEval = EvalResultValue & { artifact: ArtifactViewValue; notes?: string[] };

/** The ways a run that changes nothing ends. */
interface Ending<R, O> {
  done(result: R): O;
  invalid(problems: InputProblem[]): O;
  cancelled(options: { partial: R }): O;
  fail(kind: 'caller', message: string, options: { code: string }): O;
}

/** The rows of cells sheet_set takes, as typed values. */
const CellRows = z.array(z.array(CellInput.nullable()));

/** A sheet op's change of a source: the workbook changed, or why not. */
function sheetChange(source: string, op: (book: Workbook) => Changed, done: (changed: { changed: number; note?: string }) => void): { source: string } | string {
  const read = readWorkbook(source);
  if (!read.ok) { return `The sheet's source doesn't read (${read.problem}); fix it with artifacts/rewrite first.`; }
  const changed = op(read.book);
  if (!changed.ok) { return changed.problem; }
  done({ changed: changed.changed, ...(changed.note === undefined ? {} : { note: changed.note }) });
  return { source: writeWorkbook(changed.book) };
}

/** A deck op's change of a source, or why not. */
function deckChange<T extends object>(edit: DeckEdit<T>, done?: (edit: { ok: true; source: string } & T) => void): { source: string } | string {
  if (!edit.ok) { return edit.problem; }
  done?.(edit);
  return { source: edit.source };
}

/** The base64 of the font the browser draws diagrams with, read once. */
let browserFont: string | undefined;
function fontBase64(): string {
  browserFont ??= Buffer.from(sansFonts()[0] ?? new Uint8Array()).toString('base64');
  return browserFont;
}

/** Whether a failed call means the fn's system isn't there (not installed, not connected, switched off). */
function absent(error: CallFailed): boolean {
  const code = error.error.class === 'cancelled' ? '' : (error.error.code ?? '');
  return /NOT_FOUND|UNKNOWN|UNAVAILABLE|OFFLINE|NOT_CONNECTED|DISABLED|NO_FN/i.test(code) || /not (?:found|connected|available|installed)|no such fn|unknown fn|offline|isn't (?:connected|available)/i.test(error.message);
}

/** The run's ctx parts the pipeline uses: its signal, resources and these deps. */
interface PipelineCtx {
  readonly signal: AbortSignal;
  readonly resources: FnCtx<FnTypes>['resources'];
  readonly fns: {
    drawWidget(args: Infer<typeof widgets.fns.draw.args>): PromiseLike<Infer<typeof widgets.fns.draw.returns>>;
    renderPage(args: Infer<typeof web.fns.render.args>): PromiseLike<Infer<typeof web.fns.render.returns>>;
    readImage(args: Infer<typeof images.fns.read.args>): PromiseLike<Infer<typeof images.fns.read.returns>>;
  };
}

/** The base64 a browser drawing comes back as, as bytes. */
function fromBase64(data: string): Uint8Array {
  return new Uint8Array(Buffer.from(data, 'base64'));
}

/** What the pipeline reaches outside through, for one run. */
function outsideOf(ctx: PipelineCtx, settings: ArtifactsSettings): Outside {
  return {
    async browserMermaid(source) {
      if (!settings.ARTIFACTS_USE_BROWSER) { return undefined; }
      try {
        const drawn = await ctx.fns.renderPage({
          html: mermaidPage(source, fontBase64()), width: 1200, format: 'svg', selector: 'pre.mermaid svg', waitFor: 'body[data-done]', scripts: ['mermaid'],
          timeout: settings.ARTIFACTS_BROWSER_TIMEOUT,
        });
        return drawn.data.startsWith('<svg') ? drawn.data : { problem: drawn.console[0] ?? 'it gave no drawing' };
      } catch (error) {
        if (!(error instanceof CallFailed)) { throw error; }
        return absent(error) ? undefined : { problem: error.message };
      }
    },
    async widget(embed: WidgetEmbed, size, ground) {
      try {
        const drawn = await ctx.fns.drawWidget({
          ...('widget' in embed ? { widget: embed.widget } : { spec: embed.spec }),
          ...(embed.args === undefined ? {} : { args: embed.args }), format: 'svg', width: size.width, height: size.height, ...(ground === undefined ? {} : { ground }),
        });
        if (drawn.svg === undefined) { return { problem: drawn.problem ?? 'it gave no drawing' }; }
        return { svg: drawn.svg, width: drawn.width ?? size.width, height: drawn.height ?? size.height, title: embed.title ?? drawn.title, readAt: drawn.readAt };
      } catch (error) {
        if (!(error instanceof CallFailed)) { throw error; }
        return { problem: absent(error) ? 'the widgets system is not installed or not connected, so widgets can\'t be drawn' : error.message };
      }
    },
    async page(args) {
      try {
        const drawn = await ctx.fns.renderPage({ html: args.html, width: args.width, ...(args.height === undefined ? {} : { height: args.height }), format: args.format, timeout: settings.ARTIFACTS_BROWSER_TIMEOUT });
        return { bytes: fromBase64(drawn.data), width: drawn.width, height: drawn.height, console: drawn.console };
      } catch (error) {
        if (!(error instanceof CallFailed)) { throw error; }
        return absent(error) ? undefined : { problem: error.message };
      }
    },
    async resource(link) {
      // a picture's slot without a sample of its own
      if (link === SAMPLE_PICTURE) { return { bytes: new TextEncoder().encode(placeholder('Picture')), mime: 'image/svg+xml' }; }
      // a library image (`images:<id>`) is drawn as its current picture, so documents stay current with it
      const image = IMAGE_LINK.exec(link)?.[1];
      let uri = link;
      if (image !== undefined) {
        try {
          uri = (await ctx.fns.readImage({ image })).uri;
        } catch (error) {
          if (!(error instanceof CallFailed)) { throw error; }
          return { problem: absent(error) ? 'the images system is not installed or not connected' : error.message };
        }
      }
      const parsed = ResourceUri.safeParse(uri);
      if (!parsed.success) { return { problem: 'not a resource uri' }; }
      try {
        const stat = await ctx.resources.stat(parsed.data);
        if (stat === undefined) { return { problem: 'there is no such resource' }; }
        return { bytes: await ctx.resources.bytes(parsed.data), mime: stat.mime ?? 'application/octet-stream' };
      } catch (error) {
        return { problem: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/** How many pages a picture's document has, and its size in pixels. */
interface DrawnFacts {
  readonly pages: number;
  readonly width: number | undefined;
  readonly height: number | undefined;
}

/** Build the artifacts implementation. */
export function createArtifactsImpl(deps: ArtifactsDeps): SystemImpl<ArtifactsContract['defs']> {
  // the settings a run uses: the config's over the machine's, current from the last start or config change
  let s = deps.settings;
  const spend = deps.spend ?? new SpendApprovals();
  const memory = new EvalMemory(deps.cache);
  let evalModels: ArtifactsConfigValue['evalModels'];
  /** What evals use now: the admin's models and limit. */
  const evalSetup = (): EvalSetup => ({ spend, memory, askOver: s.ARTIFACTS_ASK_OVER, models: evalModels });
  const configure = (config: ArtifactsConfigValue | undefined): void => { s = effectiveSettings(deps.settings, config); evalModels = config?.evalModels; };
  const check = (kind: ArtifactKind, source: string): Promise<CheckResult> => checkSource(kind, source, { mermaid: (text) => deps.mermaid.check(text) }, s.ARTIFACTS_CHECK_PROBLEMS);

  /** The check of an artifact: a template's slots, and its source as it is once they are filled with sample values. */
  async function checkValue(value: Pick<ArtifactValue, 'kind' | 'source' | 'template'>): Promise<CheckResult> {
    if (value.template === undefined) { return check(value.kind, value.source); }
    const slots = templateProblems(value.kind, value.source, value.template);
    const filled = sampled(value.kind, value.source, value.template).source;
    const found = await checkSource(value.kind, filled, { mermaid: (text) => deps.mermaid.check(text) }, Number.MAX_SAFE_INTEGER);
    // a filled source has other lines than the template's own
    const content = filled === value.source ? found.problems : found.problems.map(({ line: _line, ...problem }) => ({ ...problem, message: `With sample values: ${problem.message}` }));
    return checkOf([...slots, ...content], s.ARTIFACTS_CHECK_PROBLEMS);
  }

  /** One artifact of the person's by id, or why not, for the caller. */
  async function load(data: Data, id: string): Promise<StoredRecord<ArtifactValue> | string> {
    const record = recordId(id);
    if (record === undefined) { return `"${id}" is not an artifact id: ids look like rec_… (artifacts/list or artifacts/search give them).`; }
    const own = await data.get(Artifact, record);
    if (own !== undefined) { return own; }
    const shared = await data.get(SharedArtifact, record);
    if (shared !== undefined) { return `${id} is a copy in the shared library, which only its sharer changes by sharing again: make the person's own copy with artifacts/copy and change that.`; }
    return `There is no artifact ${id} (it was deleted, or isn't the person's): find it with artifacts/search.`;
  }

  /** One artifact to read: the person's own, or a copy in the shared library. */
  async function loadAny(data: Data, id: string): Promise<AnyRecord | string> {
    const record = recordId(id);
    if (record === undefined) { return `"${id}" is not an artifact id: ids look like rec_… (artifacts/list or artifacts/search give them).`; }
    return (await data.get(Artifact, record)) ?? (await data.get(SharedArtifact, record)) ?? `There is no artifact ${id} (it was deleted, or isn't the person's): find it with artifacts/search.`;
  }

  /** One artifact of a kind to read, or why not. */
  async function loadKind(data: Data, id: string, kind: ArtifactKind): Promise<AnyRecord | string> {
    const record = await loadAny(data, id);
    if (typeof record === 'string') { return record; }
    return record.value.kind === kind ? record : `${id} is a ${record.value.kind}, not a ${kind}: this fn is for ${kind}s.`;
  }

  /** Why a source can't be kept, or undefined. */
  function tooBig(source: string): string | undefined {
    return source.length > s.ARTIFACTS_MAX_SOURCE ? `The source is ${String(source.length)} characters; an artifact holds at most ${String(s.ARTIFACTS_MAX_SOURCE)}. Split it into several artifacts.` : undefined;
  }

  /** When each artifact last told `artifact.changed` in each run, by `<artifact>:<run>`. */
  const changedAt = new Map<string, number>();

  /**
   * Tell what a write did: `artifact.created` for a new one, `artifact.reverted` for a revert, else `artifact.changed`
   * (once per artifact per run every `CHANGED_EVERY`); and `artifact.check_failed` when it broke a clean artifact.
   */
  async function told(ctx: WriteCtx, saved: StoredRecord<ArtifactValue>, before: ArtifactValue | null, how: WriteHow | undefined, checked: CheckResult): Promise<void> {
    const value = saved.value;
    const about = { artifact: saved.id, kind: value.kind, title: value.title };
    const by = ctx.run.user.id;
    if (before === null) {
      const made = typeof how === 'string' ? how : 'create';
      await ctx.emit(artifacts.events['artifact.created'], { ...about, version: saved.version, how: made, by, ...(value.chat === undefined ? {} : { chat: value.chat }) });
    } else if (typeof how === 'object') {
      await ctx.emit(artifacts.events['artifact.reverted'], { ...about, version: saved.version, to: how.revertedTo, by });
    } else {
      const now = Date.now();
      for (const [key, at] of changedAt) { if (now - at >= CHANGED_EVERY) { changedAt.delete(key); } }
      const key = `${saved.id}:${ctx.run.id}`;
      if (!changedAt.has(key)) {
        changedAt.set(key, now);
        const op = ctx.run.fn.slice(ctx.run.fn.indexOf('/') + 1);
        await ctx.emit(artifacts.events['artifact.changed'], { ...about, version: saved.version, op, by });
      }
    }
    if (checked.errors > 0 && (before === null || before.errors === 0)) { await checkFailed(ctx, saved.id, value, checked); }
  }

  /** Tell a check that found errors. */
  async function checkFailed(ctx: Pick<WriteCtx, 'emit'>, id: string, value: Pick<ArtifactValue, 'kind' | 'title'>, checked: CheckResult): Promise<void> {
    const first = checked.problems.find((problem) => problem.severity === 'error');
    const words = first === undefined ? 'An error.' : `${first.line === undefined ? '' : `Line ${String(first.line)}: `}${first.message}`;
    await ctx.emit(artifacts.events['artifact.check_failed'], { artifact: id, kind: value.kind, title: value.title, errors: checked.errors, first: words.length <= 200 ? words : `${words.slice(0, 199)}…` });
  }

  /**
   * Save a new value of an artifact (or a new artifact) with its search text and check, against the version read.
   * Gives the written view and the undo, or a problem for the caller. `quiet`: another save of the same write follows,
   * which is the one told of.
   */
  async function write(ctx: WriteCtx, given: Omit<ArtifactValue, 'text' | 'errors' | 'warnings'>, at: { id?: RecordId; expect?: number; before: ArtifactValue | null; how?: WriteHow; quiet?: true }): Promise<{ written: WrittenValue; undo: BeforeValue } | string> {
    const big = tooBig(given.source);
    if (big !== undefined) { return big; }
    const { isTemplate: _was, ...kept } = given;
    const value = { ...kept, source: prepared(given.kind, given.source), ...(given.template === undefined ? {} : { isTemplate: true }) };
    const checked = await checkValue(value);
    const full: ArtifactValue = { ...value, text: searchText(value.kind, value.source), errors: checked.errors, warnings: checked.warnings };
    try {
      const saved = await ctx.data.save(Artifact, full, { ...(at.id === undefined ? {} : { id: at.id }), ...(at.expect === undefined ? {} : { expect: at.expect }) });
      if (at.quiet !== true) { await told(ctx, saved, at.before, at.how, checked); }
      return { written: { artifact: viewOf(saved), check: checked }, undo: { id: saved.id, value: at.before } };
    } catch (error) {
      if (movedOn(error)) { return `The artifact changed since version ${String(at.expect ?? 0)} (someone edited it meanwhile): read it again and redo your change.`; }
      throw error;
    }
  }

  /** Keep pictures as resources under an artifact, by their names; one that can't be kept is left out. */
  function keptUnder(ctx: KeepCtx, id: string, pictures: readonly Picture[]): Promise<ReadonlyMap<string, string>> {
    return keepPictures(pictures, async (picture) => {
      try {
        const content = await deps.uploads.upload(ctx.signal, picture.bytes, picture.mime);
        return ResourceRecord.parse(await ctx.fns.importResource({ content, name: picture.id, path: outputPath(id) })).uri;
      } catch (error) {
        ctx.signal.throwIfAborted();
        ctx.log.warn('artifacts.import.picture', { id, picture: picture.id, problem: error instanceof Error ? error.message : String(error) });
        return undefined;
      }
    });
  }

  /** Save a new artifact made from another, with its own copies of the pictures it took over from that one's source. */
  async function writeOwn(ctx: WriteCtx & KeepCtx & Pick<FnCtx<FnTypes>, 'resources'>, value: Omit<ArtifactValue, 'text' | 'errors' | 'warnings'>, from: string, how: WriteHow): Promise<{ written: WrittenValue; undo: BeforeValue } | string> {
    const theirs = new Set(filesNamed(from));
    const pictures = await picturesAt(ctx, filesNamed(value.source).filter((uri) => theirs.has(uri)));
    return importDocument(ctx, value, [...pictures.values()], (kept) => ({ source: filesSwapped(value.source, copied(pictures, kept)) }), how);
  }

  /**
   * Save an imported document or deck. Its pictures are kept as resources under the artifact, whose id only saving gives: it is
   * saved without them first, then with them, and one whose second save doesn't come is taken out again.
   */
  async function importDocument<W extends { readonly source: string }>(
    ctx: WriteCtx & KeepCtx,
    value: Omit<ArtifactValue, 'text' | 'errors' | 'warnings'>, pictures: readonly Picture[], make: (uris: ReadonlyMap<string, string>) => W, how: WriteHow = 'import',
  ): Promise<{ written: WrittenValue; undo: BeforeValue; pictures: number; document?: W } | string> {
    if (pictures.length === 0) {
      const written = await write(ctx, value, { before: null, how });
      return typeof written === 'string' ? written : { ...written, pictures: 0 };
    }
    const plain = await write(ctx, value, { before: null, quiet: true });
    if (typeof plain === 'string') { return plain; }
    const { version } = plain.written.artifact;
    const first = RecordId.parse(plain.undo.id);
    let done = false;
    try {
      const uris = await keptUnder(ctx, first, pictures);
      const document = make(uris);
      const written = await write(ctx, { ...value, source: document.source }, { id: first, expect: version, before: null, how });
      if (typeof written === 'string') { return written; }
      done = true;
      return { ...written, pictures: uris.size, document };
    } finally {
      if (!done) { await ctx.data.remove(Artifact, first).catch(() => undefined); }
    }
  }

  /**
   * Save an imported presentation as a deck. Its charts are over a sheet artifact made with it, which is taken out again
   * when the deck can't be saved, and goes with the deck when the import is undone.
   */
  async function importDeck(ctx: Parameters<typeof importDocument>[0], read: ImportTree, comments: CommentsMode, valueOf: (kind: ArtifactKind, source: string, title: string | undefined, called?: string, said?: ImportedSlots) => Omit<ArtifactValue, 'text' | 'errors' | 'warnings'>, keeps: Keeps | undefined): Promise<{ written: WrittenValue; undo: BeforeValue; pictures: number; report: ImportReport; source: string; slots: ImportedSlots | undefined } | string> {
    const tree = deckTree(read);
    const charts = keeps === 'look' ? undefined : deckCharts(tree);
    let sheet: RecordId | undefined;
    let done = false;
    try {
      if (charts !== undefined) {
        const named = valueOf('deck', '', deckWriter.write(tree, { comments, pictureUri: () => undefined }).title).title;
        const saved = await write(ctx, valueOf('sheet', sourceOf(charts.book), undefined, `${named.slice(0, 180)}: chart data`), { before: null, how: 'import' });
        // a deck without its charts' sheet shows their numbers as tables
        if (typeof saved !== 'string') { sheet = RecordId.parse(saved.undo.id); }
      }
      const chartRange = (chart: ChartBlock) => { const range = charts?.ranges.get(chart); return sheet === undefined || range === undefined ? undefined : { sheet, range }; };
      const plan = planned(deckWriter, tree, { comments, chartRange }, keeps);
      const made = await importDocument(ctx, valueOf('deck', plan.plain.source, plan.plain.title, undefined, plan.plain.slots), plan.pictures, (uris) => plan.write((id) => uris.get(id)));
      if (typeof made === 'string') { return made; }
      done = true;
      const { report, source, slots } = made.document ?? plan.plain;
      return { slots, written: made.written, undo: { ...made.undo, ...(sheet === undefined ? {} : { also: [sheet] }) }, pictures: made.pictures, report, source };
    } finally {
      if (!done && sheet !== undefined) { await ctx.data.remove(Artifact, sheet).catch(() => undefined); }
    }
  }

  /** Change an existing artifact's source by `change`, saving against `expect` (or the version read). */
  async function change(ctx: WriteCtx, id: string, expect: number | undefined, kind: ArtifactKind | undefined, change: (value: ArtifactValue) => { source: string; title?: string; about?: string; tags?: string[]; template?: TemplateValue | null } | string, how?: WriteHow): Promise<{ written: WrittenValue; undo: BeforeValue } | string> {
    const record = await load(ctx.data, id);
    if (typeof record === 'string') { return record; }
    if (kind !== undefined && record.value.kind !== kind) { return `${id} is a ${record.value.kind}, not a ${kind}: this fn is for ${kind}s.`; }
    if (expect !== undefined && record.version !== expect) { return `The artifact is at version ${String(record.version)}, not ${String(expect)} (it changed since you read it): read it again and redo your change.`; }
    const next = change(record.value);
    if (typeof next === 'string') { return next; }
    const { text: _text, errors: _errors, warnings: _warnings, template: had, ...rest } = record.value;
    const { template: set, ...changes } = next;
    const template = set === undefined ? had : set ?? undefined;
    return write(ctx, { ...rest, ...changes, ...(template === undefined ? {} : { template }) }, { id: record.id, expect: expect ?? record.version, before: record.value, ...(how === undefined ? {} : { how }) });
  }

  /** What model work on one document is told; its progress is put between two parts of the run's. */
  const workOptions = (ctx: { readonly progress: { set(part: number, message?: string): void } }, id: string, from = 0, to = 1, spent = 0): WorkOptions => ({
    id, spend, askOver: s.ARTIFACTS_ASK_OVER, spent, progress: (part, message) => { ctx.progress.set(from + part * (to - from), message); },
  });

  /** What an imported document's report says of letters that can't be drawn here; an import goes on when they can't be looked at. */
  async function lettersOf(ctx: Pick<FnCtx<FnTypes>, 'log'>, source: string, kind?: 'deck' | 'sheet'): Promise<ImportReport> {
    try { return await lettersReport(source, kind); } catch (error) {
      ctx.log.warn('artifacts.letters-unchecked', { error: error instanceof Error ? error.message : String(error) });
      return { items: [] };
    }
  }

  /** Do model work on a document and save what came of it; one that changed nothing is saved nowhere. */
  async function workOn(
    ctx: WriteCtx & WorkCtx, id: string, expect: number | undefined, work: (source: string, record: RecordId) => Promise<Work>, nothing: string,
  ): Promise<{ result: WrittenValue & { cost: number; notes: string[]; waiting?: WaitingValue }; undo: BeforeValue } | string> {
    const record = await load(ctx.data, id);
    if (typeof record === 'string') { return record; }
    if (record.value.kind !== 'document') { return `${id} is a ${record.value.kind}, not a document: this fn is for documents.`; }
    if (expect !== undefined && record.version !== expect) { return `The artifact is at version ${String(record.version)}, not ${String(expect)} (it changed since you read it): read it again and redo your change.`; }
    const done = await work(record.value.source, record.id);
    const notes = notesOf(done);
    const more = { cost: done.cost, notes: notes.length === 0 ? [nothing] : notes, ...(done.waiting === undefined ? {} : { waiting: done.waiting }) };
    if (done.source === undefined || done.source === record.value.source) { return { result: { artifact: viewOf(record), check: await checkValue(record.value), ...more }, undo: { id: record.id, value: record.value } }; }
    const { source } = done;
    const written = await change(ctx, record.id, record.version, 'document', () => ({ source }));
    return typeof written === 'string' ? written : { result: { ...written.written, ...more }, undo: written.undo };
  }

  /** Change an artifact of one kind by `make` on its source; gives the written artifact or the problem. */
  function kindWrite(ctx: WriteCtx, id: string, expect: number | undefined, kind: ArtifactKind, make: (source: string) => { source: string } | string) {
    return change(ctx, id, expect, kind, (value) => make(value.source));
  }

  /** Run a sheet op on a sheet artifact: its written view with how many cells changed, or the problem at `path`. */
  async function sheetOp<O>(ctx: Answering<WrittenValue & { changed: number; note?: string }, O>, id: string, expect: number | undefined, path: string, op: (book: Workbook) => Changed): Promise<O> {
    let result: { changed: number; note?: string } = { changed: 0 };
    let invalidAt = 'id';
    const written = await kindWrite(ctx, id, expect, 'sheet', (source) => {
      const made = sheetChange(source, op, (done) => { result = done; });
      if (typeof made === 'string' && readWorkbook(source).ok) { invalidAt = path; }
      return made;
    });
    if (typeof written === 'string') { return ctx.invalid([{ path: invalidAt, message: written }]); }
    return ctx.done({ ...written.written, ...result }, { undo: written.undo });
  }

  /** Keep a long result as a resource under its artifact; undefined when it couldn't be kept. */
  async function keepText(ctx: Pick<FnCtx<FnTypes>, 'signal' | 'log'> & { readonly fns: { importResource(args: { content: ContentRef; name: string; path?: string }): PromiseLike<unknown> } }, id: string, text: string): Promise<string | undefined> {
    try {
      const content = await deps.uploads.upload(ctx.signal, new TextEncoder().encode(text), 'application/json');
      return ResourceRecord.parse(await ctx.fns.importResource({ content, name: `eval-${content.hash.slice(0, 12)}.json`, path: outputPath(id) })).uri;
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log.warn('artifacts.eval.not-kept', { id, problem: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /** Write an eval's answers into its sheet as it is now, but not where a cell changed since it was read. */
  async function saveAnswers<O>(
    ctx: Answering<EvalResultValue & { artifact: ArtifactViewValue; check?: CheckResult; saved?: { range: string; cells: number; moved: string[] } }, O>,
    work: { id: string; title: string; was: Workbook; plan: SheetItems; asked: Asked; done: EvalDone; keep: (text: string) => Promise<string | undefined> },
  ): Promise<O> {
    const { plan, asked, done } = work;
    let made: { changed: number; saved: number; moved: string[] } = { changed: 0, saved: 0, moved: [] };
    const save = () => kindWrite(ctx, work.id, undefined, 'sheet', (source) => sheetChange(source, (book) => {
      const written = writeAnswers(book, work.was, plan, asked, done.answers);
      if (written.ok) { made = { changed: written.changed, saved: written.saved ?? 0, moved: written.moved ?? [] }; }
      return written;
    }, () => undefined));
    let written = await save();
    // someone saved between the reading and the writing: once more on what they saved
    for (let again = 0; again < 3 && typeof written === 'string' && written.includes('changed since version'); again += 1) { written = await save(); }
    if (typeof written === 'string') { return ctx.invalid([{ path: 'saveTo', message: `The answers could not be saved: ${written} They are kept, so calling again with the same args costs nothing more.` }]); }
    const range = plan.target ?? '';
    const { moved } = made;
    const words = `${String(made.saved)} saved to ${range}${moved.length === 0 ? '' : `; ${String(moved.length)} NOT saved because the person changed their cells meanwhile (${moved.slice(0, 5).join(', ')}${moved.length > 5 ? ', …' : ''}): call again for them`}`;
    const result = await resultOf(done, asked, { blank: plan.blank, one: plan.per, saved: { words, all: moved.length === 0 }, keep: work.keep });
    return ctx.done({ ...result, saved: { range, cells: made.changed, moved: moved.slice(0, 100) }, ...written.written }, { undo: written.undo });
  }

  /** Do an eval, its items calling the fns its caller named, if any; or say what is wrong with those. */
  async function evalItems(ctx: EvalCtx & FnsCtx, work: EvalWork, fns: readonly string[] | undefined): Promise<EvalDone | { missing: string } | { invalid: InputProblem[] }> {
    if (fns === undefined) {
      const done = await evaluateItems(ctx, evalSetup(), work);
      return 'missing' in done ? done : summed(ctx, evalSetup(), work, done);
    }
    // a sample would do the first items for real, and the whole call do them again
    if (work.sample !== undefined) { return { invalid: [{ path: 'sample', message: 'Not together with fns: a sample would really make its calls, and the full call would make them again. Give a few items instead, then the rest.' }] }; }
    if (work.pictures) { return { invalid: [{ path: 'fns', message: 'Fns can\'t be called about pictures: use the kind that reads text.' }] }; }
    const lent = await lentFns(fns, ctx.fns, ctx.signal);
    const [first] = lent;
    if (first !== undefined && 'path' in first) { return { invalid: lent.flatMap((one) => ('path' in one ? [one] : [])) }; }
    const done = await evaluateWithFns(ctx, evalSetup(), work, lent.flatMap((one) => ('name' in one ? [one] : [])));
    return 'missing' in done ? done : summed(ctx, evalSetup(), work, done);
  }

  /** Rewrite every piece of an artifact with the text model, and save what came of it as one change. */
  async function rewritePieces<O>(
    args: { id: string; instructions: string; fresh?: boolean | undefined },
    ctx: EvalCtx & Pick<FnCtx<FnTypes>, 'emit'> & { readonly data: Data; done(result: RewriteResultValue & { artifact: ArtifactViewValue; check?: CheckResult }, options?: { undo: BeforeValue }): O; invalid(problems: InputProblem[]): O; cancelled(): O; fail(kind: 'caller', message: string, options: { code: string }): O },
    work: { fn: 'doc_rewrite' | 'deck_rewrite'; kind: 'document' | 'deck'; one: string; pieces: (source: string) => Pieces | InputProblem; put: (source: string, answers: EvalDone['answers']) => PutBack },
  ): Promise<O> {
    const { one } = work;
    const record = await load(ctx.data, args.id);
    if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
    if (record.value.kind !== work.kind) { return ctx.invalid([{ path: 'id', message: `${args.id} is a ${record.value.kind}, not a ${work.kind}.` }]); }
    const plan = work.pieces(record.value.source);
    if ('message' in plan) { return ctx.invalid([plan]); }
    const { items, blank } = plan;
    if (items.length === 0) { return ctx.invalid([{ path: 'id', message: 'There are no words there to rewrite.' }]); }
    const done = await evaluateItems(ctx, evalSetup(), {
      artifact: record.id, items, blank, pictures: false, fresh: args.fresh, fn: work.fn, args: jsonOf(args), by: (ai, model) => rewriteStep(ai, model, args.instructions, `${one} of a ${work.kind === 'deck' ? 'presentation' : 'document'}`),
      asked: { instructions: args.instructions, what: `rewritten ${one}`, fields: [{ name: SINGLE }] }, title: `Rewrite ${String(items.length)} ${one}${items.length === 1 ? '' : 's'} of "${record.value.title}"`,
    });
    if ('missing' in done) { return ctx.fail('caller', done.missing, { code: 'no-model' }); }
    // stopped by the person: nothing is half written, and what was made is used again
    if (ctx.signal.aborted) { return ctx.cancelled(); }
    let put: PutBack = { source: record.value.source, changed: [], same: [], moved: [] };
    let written: Awaited<ReturnType<typeof kindWrite>> | undefined;
    if (done.waiting === undefined && done.answers.size > 0) {
      const save = () => kindWrite(ctx, record.id, undefined, work.kind, (source) => { put = work.put(source, done.answers); return put.changed.length === 0 ? NOTHING_NEW : { source: put.source }; });
      written = await save();
      for (let again = 0; again < 3 && typeof written === 'string' && written.includes('changed since version'); again += 1) { written = await save(); }
      if (typeof written === 'string' && written !== NOTHING_NEW) { return ctx.invalid([{ path: 'id', message: `The rewrite could not be saved: ${written} It is kept, so calling again with the same args costs nothing more.` }]); }
    }
    const saved = typeof written === 'object' ? written : undefined;
    const result = { ...rewriteResult(done, put, one), artifact: saved === undefined ? viewOf(record) : saved.written.artifact, ...(saved === undefined ? {} : { check: saved.written.check }) };
    return saved === undefined ? ctx.done(result) : ctx.done(result, { undo: saved.undo });
  }

  /** Ask about every page, section or slide of an artifact. */
  async function evalPages<O>(
    args: EvalArgsValue & { id: string },
    ctx: EvalCtx & PipelineCtx & FnsCtx & { readonly data: Data; readonly fns: { importResource(args: { content: ContentRef; name: string; path?: string }): PromiseLike<unknown> } } & Ending<PagesEval, O>,
    work: { fn: 'doc_eval' | 'deck_eval'; kind: ArtifactKind; one: 'page' | 'section' | 'slide'; what: string; pictures: boolean; items: (source: string, outside: Outside) => Promise<PageItems | InputProblem> },
  ): Promise<O> {
    const { one } = work;
    const record = await loadKind(ctx.data, args.id, work.kind);
    if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
    const asked = askedOf(args, work.what);
    if (Array.isArray(asked)) { return ctx.invalid(asked); }
    ctx.progress.set(0, work.pictures ? `Drawing the ${one}s` : `Reading the ${one}s`);
    const plan = await work.items(record.value.source, outsideOf(ctx, s));
    if ('message' in plan) { return ctx.invalid([plan]); }
    const { items, blank, notes } = plan;
    if (items.length === 0) { return ctx.invalid([{ path: 'id', message: `There is nothing on ${blank === 1 ? `that ${one}` : `any of those ${one}s`} to ask about.` }]); }
    const done = await evalItems(ctx, {
      artifact: record.id, asked, items, blank, pictures: work.pictures, sample: args.sample, fresh: args.fresh, summary: args.summary, fn: work.fn, args: jsonOf(args),
      title: `Go through ${String(items.length)} ${one}${items.length === 1 ? '' : 's'} of "${record.value.title}"`,
    }, args.fns);
    if ('invalid' in done) { return ctx.invalid(done.invalid); }
    if ('missing' in done) { return ctx.fail('caller', done.missing, { code: 'no-model' }); }
    const result = { ...await resultOf(done, asked, { blank, one, keep: (text) => keepText(ctx, record.id, text) }), ...(notes.length === 0 ? {} : { notes: [...notes] }), artifact: viewOf(record) };
    return ctx.signal.aborted ? ctx.cancelled({ partial: result }) : ctx.done(result);
  }

  /** Change a deck artifact's source. */
  function deckWrite(ctx: WriteCtx, id: string, expect: number | undefined, make: (source: string) => { source: string } | string) {
    return kindWrite(ctx, id, expect, 'deck', make);
  }

  /** Run a deck op: its written view, or the problem at `path`. */
  async function deckOp<O>(ctx: Answering<WrittenValue, O>, id: string, expect: number | undefined, path: string, make: (source: string) => { source: string } | string): Promise<O> {
    const state = { reached: false };
    const written = await deckWrite(ctx, id, expect, (source) => { state.reached = true; return make(source); });
    if (typeof written === 'string') { return ctx.invalid([{ path: state.reached ? path : 'id', message: written }]); }
    return ctx.done(written.written, { undo: written.undo });
  }

  /** A version's value, from the hub's history (newest first, a page at a time). */
  async function versionOf(versions: (args: { type: `${string}/${string}`; id: RecordId; limit?: number; cursor?: string }) => PromiseLike<unknown>, id: RecordId, number: number): Promise<ArtifactValue | undefined> {
    let cursor: string | undefined;
    do {
      const page = RecordVersionsPage.parse(await versions({ type: Artifact.name, id, limit: 200, ...(cursor === undefined ? {} : { cursor }) }));
      const found = page.items.find((item) => item.number === number);
      if (found !== undefined) { return found.change === 'removed' ? undefined : valueOf(found.value); }
      if (page.items.some((item) => item.number < number)) { return undefined; }
      cursor = page.cursor;
    } while (cursor !== undefined);
    return undefined;
  }

  /** A sheet artifact's range as a table (for a deck's editable PowerPoint charts), read as the caller. */
  function sheetTableOf(data: Data): NonNullable<Outside['sheetTable']> {
    return async (id, range) => {
      const record = await loadKind(data, id, 'sheet');
      if (typeof record === 'string') { return { problem: record }; }
      const evaluated = evaluatedOf(record.value.source);
      if ('problem' in evaluated) { return evaluated; }
      const table = rangeTable(evaluated, range, true, true);
      return table.ok ? table.table : { problem: table.problem };
    };
  }

  /** What a kept picture is, by its uri: how many pages its document has, and its size. */
  const pictures = new Recent<DrawnFacts>(5_000, () => 1);
  /** Documents written lately for the app's View. */
  const previews = new Recent<ReturnType<typeof toLiveHtml>>(30_000_000, ({ html }) => html.length);

  /** Make a file of an artifact, or find it kept already; keep it as a hub resource. A picture says how many pages its document has. */
  async function keep(ctx: PipelineCtx & { data?: Data } & { fns: PipelineCtx['fns'] & { importResource(args: { content: ContentRef; name: string; path?: string }): PromiseLike<unknown> } }, record: AnyRecord, format: ExportFormat, options: { page?: number | undefined; width?: number | undefined; range?: string | undefined; sheet?: string | undefined; charts?: 'native' | 'picture' | undefined; markdown?: 'plain' | 'source' | undefined }): Promise<{ uri: string; name: string; mime: string; size: number; made?: Made; drawn?: DrawnFacts } | { problem: string }> {
    const value = record.value;
    const type = MIMES[format];
    // a document or deck with a widget, or a sheet picture with charts, is made again every time: its data is read now
    // a library image's current picture is read now too
    const live = ((value.kind === 'document' || value.kind === 'deck') && (/^\s*(`{3,}|~{3,})\s*widget\b/m.test(value.source) || /\]\(\s*images:rec_/.test(value.source)))
      || (value.kind === 'sheet' && format === 'png' && value.source.includes('"charts"'));
    const key = renderKey({
      kind: value.kind, source: value.source, title: value.title, format, page: options.page ?? null, width: options.width ?? null,
      range: options.range ?? null, sheet: options.sheet ?? null, ...(options.charts === 'picture' ? { charts: 'picture' } : {}), ...(options.markdown === 'source' ? { markdown: 'source' } : {}), ...(isOfficeTemplate(format) && value.template?.slots !== undefined ? { slots: value.template.slots } : {}), ...(live ? { at: Date.now() } : {}),
    });
    const name = outputName(value.title, key, type.ext);
    const uri = outputUri(record.id, name);
    const make = (): ReturnType<typeof makeFile> => makeFile({ id: record.id, template: value.template, kind: value.kind, title: value.title, source: value.source, format, page: options.page, width: options.width, range: options.range, sheet: options.sheet, charts: options.charts, markdown: options.markdown }, { ...outsideOf(ctx, s), ...(ctx.data === undefined ? {} : { sheetTable: sheetTableOf(ctx.data) }) });
    const factsOf = (made: Made): DrawnFacts => ({ pages: made.pages ?? 1, width: made.width, height: made.height });
    if (!live) {
      const parsed = ResourceUri.safeParse(uri);
      const kept = parsed.success ? await ctx.resources.stat(parsed.data).catch(() => undefined) : undefined;
      if (kept !== undefined) {
        // the picture is kept, not how many pages it is one of: after a restart that is worked out once more
        const drawn = format !== 'png' ? undefined : await pictures.get(uri, async () => {
          const made = await make();
          if ('problem' in made) { throw new Error(made.problem); }
          return factsOf(made);
        }).catch(() => undefined);
        return { uri: kept.uri, name, mime: type.mime, size: kept.size ?? 0, ...(drawn === undefined ? {} : { drawn }) };
      }
    }
    const made = await make();
    if ('problem' in made) { return made; }
    if (!live && format === 'png') { void pictures.get(uri, () => Promise.resolve(factsOf(made))); }
    const content = await deps.uploads.upload(ctx.signal, made.bytes, made.mime);
    const imported = ResourceRecord.parse(await ctx.fns.importResource({ content, name, path: outputPath(record.id) }));
    return { uri: imported.uri, name, mime: made.mime, size: made.bytes.byteLength, made, drawn: factsOf(made) };
  }

  return {
    lifecycle: {
      started: (ctx) => {
        configure(ctx.config);
        memory.prune();
        // drawing the letters takes a moment: the system serves meanwhile
        void deps.fonts?.tell((notice) => ctx.notifyAdmins(notice)).catch((error: unknown) => { ctx.log.warn('artifacts.fonts.not-told', { problem: error instanceof Error ? error.message : String(error) }); });
        return Promise.resolve();
      },
      configured: (ctx) => { configure(ctx.config); return Promise.resolve(); },
    },
    // the config page's checks (`configComponent.actions`): the machine's settings, and each renderer tried
    actions: {
      artifact_defaults: () => Promise.resolve(machineDefaults(deps.settings)),
      eval_models: async (_input, ctx) => roleChoices(await ctx.ai()),
      check_renderers: () => checkRenderers({ mermaid: deps.mermaid, ...(deps.fonts === undefined ? {} : { fonts: deps.fonts }) }),
    },
    fns: {
      create: {
        async run(args, ctx) {
          const value = {
            kind: args.kind, title: args.title.trim(), about: (args.about ?? '').trim(), source: args.source, tags: [...new Set((args.tags ?? []).map((tag) => tag.trim().toLowerCase()))],
            ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }), madeBy: ctx.run.id,
          };
          const written = await write(ctx, value, { before: null });
          if (typeof written === 'string') { return ctx.invalid([{ path: 'source', message: written }]); }
          ctx.log.info('artifacts.created', { id: written.written.artifact.id, kind: args.kind, errors: written.written.check.errors });
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      read: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          let source = record.value.source;
          let version = record.version;
          if (args.version !== undefined && args.version !== record.version) {
            if (isShared(record)) { return ctx.invalid([{ path: 'version', message: 'A shared copy keeps only its latest version here.' }]); }
            const older = await versionOf(ctx.fns.versions, record.id, args.version);
            if (older === undefined) { return ctx.invalid([{ path: 'version', message: `${args.id} has no version ${String(args.version)}; artifacts/versions lists them.` }]); }
            source = older.source;
            version = args.version;
          }
          const lines = source.split('\n');
          const from = Math.max(1, args.offset ?? 1);
          const limit = args.limit ?? s.ARTIFACTS_READ_LINES;
          const shown = lines.slice(from - 1, from - 1 + limit);
          const to = from - 1 + shown.length;
          return ctx.done({ artifact: viewOf(record), source: shown.join('\n'), from, to, lines: lines.length, more: to < lines.length, version });
        },
      },
      list: {
        async run(args, ctx) {
          const filters = [
            ...(args.kind === undefined ? [] : [{ field: 'kind', op: 'is' as const, value: args.kind }]),
            ...(args.tag === undefined ? [] : [{ field: 'tags', op: 'contains' as const, value: args.tag.toLowerCase() }]),
          ];
          const query = { query: { filters, limit: args.limit ?? 20, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) } };
          const page = args.library === 'shared' ? await ctx.data.find(SharedArtifact, query) : await ctx.data.find(Artifact, query);
          return ctx.done({ items: page.items.map(viewOf), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) });
        },
      },
      search: {
        async run(args, ctx) {
          const filters = args.kind === undefined ? [] : [{ field: 'kind', op: 'is' as const, value: args.kind }];
          const query = { search: args.query, query: { filters, limit: args.limit ?? 8 } };
          const page = args.library === 'shared' ? await ctx.data.find(SharedArtifact, query) : await ctx.data.find(Artifact, query);
          const hits = page.items.map((record: AnyRecord) => {
            if (record.value.kind === 'document') { return { artifact: viewOf(record), ...bestSection(record.value.source, args.query) }; }
            return { artifact: viewOf(record), snippet: record.value.text.replace(/\s+/g, ' ').slice(0, 200) };
          });
          return ctx.done({ hits });
        },
      },
      edit: {
        async run(args, ctx) {
          let replaced: number[] = [];
          let problems: Array<{ path: string; message: string }> | undefined;
          const written = await change(ctx, args.id, args.expect, undefined, (value) => {
            const applied = applyEdits(value.source, args.edits);
            if (!applied.ok) { problems = applied.problems; return 'edits'; }
            replaced = applied.replaced;
            return { source: applied.text };
          });
          if (problems !== undefined) { return ctx.invalid(problems); }
          if (typeof written === 'string') { return ctx.invalid([{ path: 'id', message: written }]); }
          return ctx.done({ ...written.written, replaced }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      rewrite: {
        async run(args, ctx) {
          const written = await change(ctx, args.id, args.expect, undefined, () => ({
            source: args.source,
            ...(args.title === undefined ? {} : { title: args.title.trim() }),
            ...(args.about === undefined ? {} : { about: args.about.trim() }),
            ...(args.tags === undefined ? {} : { tags: [...new Set(args.tags.map((tag) => tag.trim().toLowerCase()))] }),
          }));
          if (typeof written === 'string') { return ctx.invalid([{ path: 'id', message: written }]); }
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      check: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const checked = await checkValue(record.value);
          if (checked.errors > 0) { await checkFailed(ctx, record.id, record.value, checked); }
          return ctx.done(checked);
        },
      },
      render: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const format = 'png';
          const width = args.width ?? s.ARTIFACTS_RENDER_WIDTH;
          const checked = await checkValue(record.value);
          // a template is drawn filled with its sample values
          const drawn: AnyRecord = record.value.template === undefined ? record : { ...record, value: { ...record.value, source: prepared(record.value.kind, sampled(record.value.kind, record.value.source, record.value.template).source) } };
          const kept = await keep(ctx, drawn, format, { page: args.page ?? 1, width, range: args.range, sheet: args.sheet });
          if ('problem' in kept) { return ctx.fail('caller', `${record.value.title} could not be drawn: ${kept.problem}`); }
          ctx.expose(hub.fns.resource_send);
          const { made, drawn: facts } = kept;
          const pages = facts?.pages ?? 1;
          const page = Math.min(args.page ?? 1, pages);
          const note = [
            `Look at it with hub/resource_send and uri ${kept.uri}.`,
            ...(args.page !== undefined && args.page > pages ? [`It has ${String(pages)} pages, so page ${String(pages)} was drawn.`] : []),
            ...(made?.notes ?? []),
          ].join(' ');
          return ctx.done({ images: [{ uri: kept.uri, page, width: facts?.width ?? width, height: facts?.height ?? Math.round(width * 1.414) }], pages, check: checked, note });
        },
      },
      preview: {
        async run(args, ctx) {
          const { html, fonts } = await previews.get(renderKey({ preview: args.source }), () => Promise.resolve().then(async () => {
            const doc = parseDoc(args.source.replace(/\r\n/g, '\n'));
            return toLiveHtml(doc.tree, doc.front, doc.front.title ?? 'Document', await coloredCode(doc));
          }));
          const have = new Set(args.have);
          return ctx.done({ html, fonts: fonts.map(({ name, css }) => (have.has(name) ? { name } : { name, css })) });
        },
      },
      export: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          if (!formatsOf(record.value.kind).includes(args.format)) {
            return ctx.invalid([{ path: 'format', message: `A ${record.value.kind} exports as ${formatsOf(record.value.kind).join(', ')}, not ${args.format}.` }]);
          }
          const paged = args.format === 'png' && (record.value.kind === 'document' || record.value.kind === 'deck');
          const kept = await keep(ctx, record, args.format, { page: paged ? (args.page ?? 1) : undefined, range: args.range, sheet: args.sheet, charts: args.charts, markdown: args.markdown });
          if ('problem' in kept) { return ctx.fail('caller', `${record.value.title} could not be exported as ${args.format}: ${kept.problem}`); }
          ctx.log.info('artifacts.exported', { id: record.id, format: args.format, size: kept.size, made: kept.made !== undefined });
          await ctx.emit('artifact.exported', { artifact: record.id, kind: record.value.kind, title: record.value.title, format: args.format, uri: kept.uri, size: kept.size, by: ctx.run.user.id });
          return ctx.done({ uri: kept.uri, name: kept.name, mime: kept.mime, size: kept.size, format: args.format });
        },
      },
      import: {
        async run(args, ctx) {
          const uri = ResourceUri.safeParse(args.uri);
          if (!uri.success) { return ctx.invalid([{ path: 'uri', message: `"${args.uri}" is not a resource uri: give a hub resource (hub://resources/…) or a file a system serves (file:///…).` }]); }
          const stat = await ctx.resources.stat(uri.data);
          if (stat === undefined) { return ctx.invalid([{ path: 'uri', message: `There is no resource ${args.uri}.` }]); }
          const name = stat.name;
          const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();
          const mime = stat.mime ?? '';
          const csv = ext === 'csv' || ext === 'tsv' || mime === 'text/csv';
          const html = ext === 'html' || ext === 'htm' || mime === 'text/html';
          // a CSV often comes with Excel's type
          const found = csv ? undefined : treeFile(name, mime);
          const kind: ArtifactKind = args.kind ?? (ext === 'mmd' || ext === 'mermaid' ? 'diagram' : csv ? 'sheet' : html ? 'page' : found?.kind ?? 'document');
          const plain = ['md', 'markdown', 'txt', 'mmd', 'mermaid'].includes(ext) || mime.startsWith('text/markdown') || mime === 'text/plain';
          if (args.uses !== undefined && args.as !== 'template') { return ctx.invalid([{ path: 'uses', message: 'Only a template keeps a part of a file: give `as: "template"` with it, or leave it out.' }]); }
          const uses = args.as === 'template' ? args.uses ?? 'look' : undefined;
          const only = noLook(kind);
          if (uses === 'look' && only !== undefined) { return ctx.invalid([{ path: 'uses', message: `${only} Make a template of the whole file with \`uses: "both"\`.` }]); }
          /** A new artifact of what was read; a template's slots are the ones in its source, with what the file said of them. */
          const valueOf = (made: ArtifactKind, source: string, title: string | undefined, called?: string, said?: ImportedSlots) => {
            // what is made beside it (a deck's chart numbers) is no template
            const keeps = called === undefined ? uses : undefined;
            const slots = keeps === undefined ? undefined : importedSlots(slotTexts({ kind: made, source }), said);
            // a title with slots in it is what the template's copies are called, not the template
            const shown = title === undefined || title.includes('{{') || uses === 'look' ? undefined : title;
            return {
              kind: made, title: called ?? (args.title ?? shown ?? name.replace(/\.[^.]+$/, '')).slice(0, 200), about: uses === 'look' ? `The look of ${name}.` : `Imported from ${name}.`, source, tags: [],
              ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }), madeBy: ctx.run.id,
              ...(keeps === undefined ? {} : { template: { uses: keeps, ...(slots === undefined ? {} : { slots }) } }),
            };
          };
          const slotsOf = (source: string, said?: ImportedSlots) => (uses === undefined ? {} : { slots: slotRows(slotTypes(importedSlots(slotTexts({ kind, source }), said)).root) });
          // a Word, PowerPoint, Excel, OpenDocument, RTF, EPUB, HTML or PDF file is read whole: its look, its pictures, its notes
          const tree = found?.kind === kind && !plain ? found : undefined;
          if (tree !== undefined) {
            try {
              checkSize(stat.size);
              ctx.progress.set(0.05, 'Reading the file');
              const file = await readImport(tree.name, await ctx.resources.bytes(uri.data), { ...(args.pages === undefined ? {} : { pages: args.pages }), ...(deps.cache === undefined ? {} : { cache: deps.cache }) });
              if (file.pictures.length > 0) { ctx.progress.set(0.35, `Keeping ${String(file.pictures.length)} picture${file.pictures.length === 1 ? '' : 's'}`); }
              const comments = args.comments ?? 'report';
              if (kind === 'deck') {
                const made = await importDeck(ctx, file, comments, valueOf, uses);
                if (typeof made === 'string') { return ctx.invalid([{ path: 'uri', message: made }]); }
                const report = answerOf(merged(made.report, await lettersOf(ctx, made.source, 'deck')), made.pictures);
                ctx.log.info('artifacts.imported', { id: made.written.artifact.id, format: file.format, size: stat.size ?? null, pictures: made.pictures, dropped: report.dropped.length });
                return ctx.done({ ...made.written, lost: report.dropped, report, ...slotsOf(made.source, made.slots) }, { undo: made.undo });
              }
              if (kind === 'sheet') {
                const whole = sourceOf(treeBook(file));
                const source = uses === 'look' ? lookTemplate('sheet', whole) : whole;
                const saved = await write(ctx, valueOf(kind, source, undefined), { before: null, how: 'import' });
                if (typeof saved === 'string') { return ctx.invalid([{ path: 'uri', message: saved }]); }
                const report = answerOf(uses === 'look' ? lookReport('sheet', source, file.report) : merged(file.report, await lettersOf(ctx, source, 'sheet')), 0);
                ctx.log.info('artifacts.imported', { id: saved.written.artifact.id, format: file.format, size: stat.size ?? null, pictures: 0, dropped: report.dropped.length });
                return ctx.done({ ...saved.written, lost: report.dropped, report, ...slotsOf(source) }, { undo: saved.undo });
              }
              const read = documentTree(file);
              const plan = planned(documentWriter, read, { comments }, uses);
              const { plain: plainly } = plan;
              const made = await importDocument(ctx, valueOf(kind, plainly.source, plainly.title, undefined, plainly.slots), plan.pictures, (uris) => plan.write((id) => uris.get(id)));
              if (typeof made === 'string') { return ctx.invalid([{ path: 'uri', message: made }]); }
              // each step is saved as a version of its own: the pictures of scanned pages, their text, the tidied text
              const imported = made.document ?? plainly;
              let [written, source] = [made.written, imported.source];
              const { id } = written.artifact;
              const save = async (work: Work): Promise<void> => {
                if (work.source === undefined) { return; }
                const next = work.source;
                const saved = await change(ctx, id, written.artifact.version, 'document', () => ({ source: next }));
                if (typeof saved === 'string') { throw new Error(saved); }
                [written, source] = [saved.written, next];
              };
              const scans = await readScansOf(ctx, source, workOptions(ctx, id, 0.5, 0.8));
              await save(scans);
              const tidying = args.tidy ?? 'auto';
              const wanted = uses !== 'look' && (tidying === 'on' || (tidying === 'auto' && read.guessed === true && looksPoor(source)));
              // text that isn't read yet is tidied once it is, if anyone wants it
              const tidied = wanted && scans.waiting === undefined ? await tidyOf(ctx, source, workOptions(ctx, id, 0.8, 0.98, scans.cost), tidying === 'auto') : undefined;
              if (tidied !== undefined) { await save(tidied); }
              const report = answerOf(merged(imported.report, scans.report, ...(tidied === undefined ? [] : [tidied.report]), await lettersOf(ctx, source)), made.pictures, onlyScans(source));
              const cost = scans.cost + (tidied?.cost ?? 0);
              const waiting = scans.waiting ?? tidied?.waiting;
              ctx.log.info('artifacts.imported', { id, format: read.format, size: stat.size ?? null, pages: read.pages ?? null, pictures: made.pictures, dropped: report.dropped.length, cost });
              return ctx.done({ ...written, lost: report.dropped, report, ...slotsOf(source, plainly.slots), ...(cost === 0 ? {} : { cost }), ...(waiting === undefined ? {} : { waiting }) }, { undo: made.undo });
            } catch (error) {
              if (error instanceof ImportRefused) { return ctx.invalid([{ path: 'uri', message: `${name} can't be imported. ${error.message}` }]); }
              throw error;
            }
          }
          const lost: string[] = [];
          let changed: string[] = [];
          let source: string;
          if (kind === 'sheet') {
            if (csv || plain) {
              source = writeWorkbook(fromCsv(await ctx.resources.text(uri.data)));
            } else {
              return ctx.invalid([{ path: 'kind', message: 'Only a spreadsheet (.xlsx, .ods) or CSV becomes a sheet.' }]);
            }
          } else if (kind === 'page' || kind === 'deck') {
            if (!(html && kind === 'page') && !plain) { return ctx.invalid([{ path: 'kind', message: kind === 'page' ? 'Only an HTML file becomes a page.' : 'Only a presentation (.pptx, .potx, .odp) or a Markdown file becomes a deck.' }]); }
            source = await ctx.resources.text(uri.data);
          } else if (plain) {
            source = await ctx.resources.text(uri.data);
            if (kind === 'document') {
              const normal = normaliseMarkdown(source);
              source = normal.source;
              changed = answerOf(merged(normal.report, await lettersOf(ctx, source)), 0).approximated;
            }
          } else {
            if (found?.kind === 'deck' || found?.kind === 'sheet') { return ctx.invalid([{ path: 'kind', message: `A ${found.kind === 'deck' ? 'presentation becomes a deck' : 'spreadsheet becomes a sheet'}: leave \`kind\` out, or give ${found.kind}.` }]); }
            if (kind === 'diagram') { return ctx.invalid([{ path: 'kind', message: 'Only a Mermaid file (.mmd) or text becomes a diagram.' }]); }
            const read = ResourceReadResult.parse(await ctx.fns.readResource({ uri: uri.data, form: 'markdown', maxChars: 200_000 }));
            source = read.text;
            lost.push('Page layout, fonts, colours, headers and footers, comments and tracked changes are not kept.');
            if (read.truncated) { lost.push(`Only the first ${String(read.text.length)} characters were read; the rest was left out.`); }
            if (/!\[[^\]]*\]\((?!hub:|file:)/.test(source)) { lost.push('Pictures inside the file were not kept as resources; their places are marked.'); }
          }
          if (uses === 'look' && isLookKind(kind)) { source = lookTemplate(kind, source); }
          const written = await write(ctx, valueOf(kind, source, undefined), { before: null, how: 'import' });
          if (typeof written === 'string') { return ctx.invalid([{ path: 'uri', message: written }]); }
          return ctx.done({ ...written.written, ...slotsOf(source), lost, report: { kept: [], approximated: changed, dropped: lost, pictures: 0 } }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_read_scans: {
        async run(args, ctx) {
          const done = await workOn(ctx, args.id, args.expect, async (source, id) => {
            const read = await readScansOf(ctx, source, workOptions(ctx, id));
            return read.source === undefined ? read : { ...read, report: merged(read.report, await lettersOf(ctx, read.source)) };
          }, 'There is no scanned page in this document that is still a picture.');
          return typeof done === 'string' ? ctx.invalid([{ path: 'id', message: done }]) : ctx.done(done.result, { undo: done.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_tidy: {
        async run(args, ctx) {
          const done = await workOn(ctx, args.id, args.expect, (source, id) => tidyOf(ctx, source, workOptions(ctx, id)), 'There is nothing in this document to tidy.');
          return typeof done === 'string' ? ctx.invalid([{ path: 'id', message: done }]) : ctx.done(done.result, { undo: done.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      versions: {
        async run(args, ctx) {
          const id = recordId(args.id);
          if (id === undefined) { return ctx.invalid([{ path: 'id', message: `"${args.id}" is not an artifact id.` }]); }
          const page = RecordVersionsPage.parse(await ctx.fns.versions({ type: Artifact.name, id, limit: args.limit ?? 20 }));
          const items = page.items.map((item) => {
            const parsed = valueOf(item.value);
            return {
              version: item.number, change: item.change, at: new Date(item.at),
              ...(item.by === undefined ? {} : { by: item.by }), ...(item.run === undefined ? {} : { run: item.run }),
              title: parsed?.title ?? '', size: parsed?.source.length ?? 0,
            };
          });
          if (items.length === 0) { return ctx.invalid([{ path: 'id', message: `There is no artifact ${args.id}.` }]); }
          return ctx.done({ items });
        },
      },
      diff: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const to = args.to ?? record.version;
          const older = await versionOf(ctx.fns.versions, record.id, args.from);
          const newer = to === record.version ? record.value : await versionOf(ctx.fns.versions, record.id, to);
          if (older === undefined) { return ctx.invalid([{ path: 'from', message: `${args.id} has no version ${String(args.from)}.` }]); }
          if (newer === undefined) { return ctx.invalid([{ path: 'to', message: `${args.id} has no version ${String(to)}.` }]); }
          const patch = createTwoFilesPatch(`version ${String(args.from)}`, `version ${String(to)}`, older.source, newer.source, '', '', { context: 2 });
          const lines = patch.split('\n').slice(2);
          const added = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
          const removed = lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length;
          return ctx.done({ diff: lines.join('\n'), added, removed });
        },
      },
      revert: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const older = await versionOf(ctx.fns.versions, record.id, args.version);
          if (older === undefined) { return ctx.invalid([{ path: 'version', message: `${args.id} has no version ${String(args.version)}; artifacts/versions lists them.` }]); }
          const written = await change(ctx, args.id, record.version, undefined, () => ({ source: older.source, title: older.title, about: older.about, tags: older.tags, template: older.template ?? null }), { revertedTo: args.version });
          if (typeof written === 'string') { return ctx.invalid([{ path: 'id', message: written }]); }
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      remove: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          await ctx.data.remove(Artifact, record.id);
          memory.forget(record.id);
          await ctx.emit('artifact.removed', { artifact: record.id, kind: record.value.kind, title: record.value.title, by: ctx.run.user.id });
          return ctx.done({ removed: true, title: record.value.title }, { undo: { id: record.id, value: record.value } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      share: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const person = ctx.run.user.id;
          const earlier = (await ctx.data.find(SharedArtifact, { query: { filters: [{ field: 'sharedFrom', op: 'is', value: record.id }, { field: 'sharedBy', op: 'is', value: person }], limit: 1 } })).items[0];
          const value: SharedValue = { ...record.value, sharedFrom: record.id, sharedBy: person };
          const saved = await ctx.data.save(SharedArtifact, value, earlier === undefined ? {} : { id: earlier.id });
          ctx.log.info('artifacts.shared', { id: record.id, shared: saved.id, again: earlier !== undefined });
          await ctx.emit('artifact.shared', { artifact: record.id, shared: saved.id, kind: record.value.kind, title: record.value.title, again: earlier !== undefined, by: person });
          return ctx.done({ shared: viewOf(saved), updated: earlier !== undefined }, { undo: { id: saved.id, value: earlier?.value ?? null } });
        },
        undo: (payload, ctx) => restoreShared(ctx.data, payload),
      },
      unshare: {
        async run(args, ctx) {
          const id = recordId(args.id);
          if (id === undefined) { return ctx.invalid([{ path: 'id', message: `"${args.id}" is not an artifact id.` }]); }
          const person = ctx.run.user.id;
          const shared = (await ctx.data.get(SharedArtifact, id)) ?? (await ctx.data.find(SharedArtifact, { query: { filters: [{ field: 'sharedFrom', op: 'is', value: id }, { field: 'sharedBy', op: 'is', value: person }], limit: 1 } })).items[0];
          if (shared === undefined) { return ctx.invalid([{ path: 'id', message: `${args.id} is not in the shared library (artifacts/list with library: shared lists what is).` }]); }
          if (shared.value.sharedBy !== person) { return ctx.invalid([{ path: 'id', message: `"${shared.value.title}" was shared by someone else: only they can take it out of the shared library.` }]); }
          await ctx.data.remove(SharedArtifact, shared.id);
          await ctx.emit('artifact.unshared', { artifact: shared.value.sharedFrom, shared: shared.id, kind: shared.value.kind, title: shared.value.title, by: person });
          return ctx.done({ removed: true, title: shared.value.title }, { undo: { id: shared.id, value: shared.value } });
        },
        undo: (payload, ctx) => restoreShared(ctx.data, payload),
      },
      copy: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const from = isShared(record) ? `Copied from the shared "${record.value.title}" (${record.id}).` : `Copied from "${record.value.title}" (${record.id}).`;
          const about = `${record.value.about === '' ? '' : `${record.value.about} `}${from}`.slice(0, 500);
          const value = {
            kind: record.value.kind, title: (args.title ?? record.value.title).trim(), about, source: record.value.source, tags: record.value.tags,
            ...(record.value.template === undefined ? {} : { template: record.value.template }),
            ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }), madeBy: ctx.run.id,
          };
          const written = await writeOwn(ctx, value, record.value.source, 'copy');
          if (typeof written === 'string') { return ctx.invalid([{ path: 'id', message: written }]); }
          await ctx.emit('artifact.copied', { artifact: written.written.artifact.id, from: record.id, kind: record.value.kind, title: written.written.artifact.title, by: ctx.run.user.id });
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      // ── Templates ──
      templates: {
        async run(args, ctx) {
          const filters = [
            { field: 'isTemplate', op: 'is' as const, value: true },
            ...(args.kind === undefined ? [] : [{ field: 'kind', op: 'is' as const, value: args.kind }]),
          ];
          const query = { ...(args.query === undefined ? {} : { search: args.query }), query: { filters, limit: 50 } };
          const from = args.from ?? 'all';
          const mine = from === 'shared' ? [] : (await ctx.data.find(Artifact, query)).items;
          const shared = from === 'mine' ? [] : (await ctx.data.find(SharedArtifact, query)).items;
          // the person's own shared copies are the templates they already have
          const have = new Set<string>(mine.map((record) => record.id));
          const found: AnyRecord[] = [...mine, ...shared.filter((record) => !have.has(record.value.sharedFrom))];
          const category = args.category?.trim().toLowerCase();
          const items = found.flatMap((record) => {
            const template = record.value.template;
            return template === undefined || (category !== undefined && template.category !== category) ? [] : [{ artifact: viewOf(record), template: templateInfo(template) }];
          });
          return ctx.done({ items });
        },
      },
      template_slots: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const { template, kind, source } = record.value;
          if (template === undefined) { return ctx.invalid([{ path: 'id', message: notTemplate(record) }]); }
          const { root } = slotTypes(template.slots);
          const found = slotsUsed(kind, source, root);
          return ctx.done({
            ...(isGinTypeDef(template.slots) ? { slots: template.slots } : {}), rows: slotRows(root), ...(template.guide === undefined ? {} : { guide: template.guide }),
            used: [...found.used], unused: unusedSlots(root, found.used), undeclared: [...found.undeclared],
          });
        },
      },
      from_template: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.template);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'template', message: record }]); }
          const { template, kind, source } = record.value;
          if (template === undefined) { return ctx.invalid([{ path: 'template', message: notTemplate(record) }]); }
          const how = args.fill ?? (args.values === undefined ? 'model' : 'values');
          const values = checkValues(template.slots, args.values ?? {}, how === 'model');
          if (!values.ok) { return ctx.invalid(values.problems); }
          let filled;
          try {
            filled = fill(kind, source, slotTypes(template.slots).root, values.values, how === 'model');
          } catch (error) {
            if (!(error instanceof TooManyRepeats)) { throw error; }
            return ctx.invalid([{ path: 'values', message: error.message }]);
          }
          const bad = filled.problems.filter((problem) => problem.severity === 'error');
          if (bad.length > 0) { return ctx.invalid(bad.map((problem) => ({ path: 'template', message: problem.message }))); }
          // a template that gives only its look has a few words that show it, which nobody wants in theirs
          const bare = template.uses === 'look' && isLookKind(kind);
          const value = {
            kind, title: args.title.trim(), about: `Made from the template "${record.value.title}".`, source: bare ? startWithLook(kind, filled.source, args.title.trim()) : filled.source,
            tags: args.tags === undefined ? record.value.tags : [...new Set(args.tags.map((tag) => tag.trim().toLowerCase()))],
            madeFrom: { template: record.id, version: record.version, ...(args.values === undefined ? {} : { values: values.values }) },
            ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }), madeBy: ctx.run.id,
          };
          const written = await writeOwn(ctx, value, source, 'template');
          if (typeof written === 'string') { return ctx.invalid([{ path: 'values', message: written }]); }
          ctx.log.info('artifacts.from_template', { id: written.written.artifact.id, template: record.id, fill: how, unfilled: filled.unfilled.length });
          const next = [
            bare ? 'It has the look of the template and nothing in it yet.' : 'It is a copy of the template.',
            filled.unfilled.length === 0 ? 'Write its content now from the chat' : `Replace each slot still written as {{…}} (${filled.unfilled.join(', ')}) from the chat, and write the rest`,
            `with the edit fns for a ${kind}${template.guide === undefined ? '' : ', following `guide`'}; ask the person for what you don't know.`,
          ].join(' ');
          return ctx.done({ ...written.written, unfilled: filled.unfilled, ...(how === 'values' ? {} : { next, ...(template.guide === undefined ? {} : { guide: template.guide }) }) }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      apply_look: {
        async run(args, ctx) {
          const target = await load(ctx.data, args.id);
          if (typeof target === 'string') { return ctx.invalid([{ path: 'id', message: target }]); }
          const none = noLook(target.value.kind);
          if (none !== undefined) { return ctx.invalid([{ path: 'id', message: none }]); }
          const id = args.from ?? target.value.madeFrom?.template;
          if (id === undefined) { return ctx.invalid([{ path: 'from', message: `"${target.value.title}" wasn't made from a template: say whose look it gets (artifacts/templates lists them).` }]); }
          const from = await loadAny(ctx.data, id);
          if (typeof from === 'string') { return ctx.invalid([{ path: 'from', message: from }]); }
          if (from.value.kind !== target.value.kind) { return ctx.invalid([{ path: 'from', message: `"${from.value.title}" is a ${from.value.kind}, and "${target.value.title}" a ${target.value.kind}: a look goes only between two of a kind.` }]); }
          let made: { applied: LookPart[]; skipped: string[] } = { applied: [], skipped: [] };
          let at = 'id';
          // the look's pictures (a logo) as the target's own: those it has already, else kept once it is known which it takes
          const lookOn = (value: ArtifactValue) => applyLook(value.kind, value.source, filesSwapped(from.value.source, copiesIn(value.source, from.value.source)), args.parts);
          const first = lookOn(target.value);
          const theirs = new Set(filesNamed(from.value.source));
          const had = new Set(filesNamed(target.value.source));
          const pictures = await picturesAt(ctx, first.ok ? filesNamed(first.source).filter((uri) => theirs.has(uri) && !had.has(uri)) : []);
          const own = pictures.size === 0 ? new Map<string, string>() : copied(pictures, await keptUnder(ctx, target.id, [...pictures.values()]));
          const written = await change(ctx, args.id, args.expect, undefined, (value) => {
            const look = lookOn(value);
            if (!look.ok) { at = 'parts'; return look.problem; }
            made = { applied: look.applied, skipped: look.skipped };
            return { source: filesSwapped(look.source, own) };
          });
          if (typeof written === 'string') { return ctx.invalid([{ path: at, message: written }]); }
          ctx.log.info('artifacts.look', { id: args.id, from: id, applied: made.applied.length });
          return ctx.done({ ...written.written, ...made }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      template_set: {
        async run(args, ctx) {
          let problems: string[] = [];
          let rows: Infer<typeof SlotInfo>[] = [];
          const written = await change(ctx, args.id, args.expect, undefined, (value) => {
            if (args.template === null) { return { source: value.source, template: null }; }
            const { slots, guide, uses, category, preview } = args.template;
            const before = value.template;
            const given = slots === undefined ? before?.slots : wireJson(slots);
            const all = args.detect === true ? detectSlots(slotTexts(value), given) : given;
            problems = slotsProblems(all);
            if (problems.length > 0) { return 'slots'; }
            rows = slotRows(slotTypes(all).root);
            const says = (guide ?? before?.guide ?? '').trim();
            const group = (category ?? before?.category ?? '').trim().toLowerCase();
            const samples = preview ?? before?.preview;
            return {
              source: value.source,
              template: {
                uses: uses ?? before?.uses ?? 'both', ...(all === undefined ? {} : { slots: all }), ...(says === '' ? {} : { guide: says }),
                ...(group === '' ? {} : { category: group }), ...(samples === undefined ? {} : { preview: samples }),
              },
            };
          });
          if (problems.length > 0) { return ctx.invalid(problems.map((message) => ({ path: 'template.slots', message }))); }
          if (typeof written === 'string') { return ctx.invalid([{ path: 'id', message: written }]); }
          return ctx.done({ ...written.written, slots: rows }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      // ─── Sheets ───
      sheet_outline: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'sheet');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const evaluated = evaluatedOf(record.value.source);
          if ('problem' in evaluated) { return ctx.invalid([{ path: 'id', message: `${evaluated.problem} Fix it with artifacts/rewrite.` }]); }
          return ctx.done({ artifact: viewOf(record), ...outlineBook(evaluated) });
        },
      },
      sheet_eval: {
        async run(args, ctx) {
          // answers that aren't saved can be about a shared copy too
          const record = args.saveTo === undefined ? await loadKind(ctx.data, args.id, 'sheet') : await load(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          if (record.value.kind !== 'sheet') { return ctx.invalid([{ path: 'id', message: `${args.id} is a ${record.value.kind}, not a sheet.` }]); }
          const asked = askedOf(args, 'row of a table, or one cell');
          if (Array.isArray(asked)) { return ctx.invalid(asked); }
          const read = evaluatedOf(record.value.source);
          if ('problem' in read) { return ctx.invalid([{ path: 'id', message: `The sheet's source doesn't read (${read.problem}); fix it with artifacts/rewrite first.` }]); }
          const plan = sheetItems(read, args, asked, args.fields !== undefined);
          if ('message' in plan) { return ctx.invalid([plan]); }
          const { items, blank, per } = plan;
          if (items.length === 0) { return ctx.invalid([{ path: 'range', message: 'Every cell of the range is blank: there is nothing to ask about.' }]); }
          const done = await evalItems(ctx, {
            artifact: record.id, asked, items, blank, pictures: false, sample: args.sample, fresh: args.fresh, summary: args.summary, fn: 'sheet_eval', args: jsonOf(args),
            title: `Go through ${String(items.length)} ${per}${items.length === 1 ? '' : 's'} of "${record.value.title}"`,
          }, args.fns);
          if ('invalid' in done) { return ctx.invalid(done.invalid); }
          if ('missing' in done) { return ctx.fail('caller', done.missing, { code: 'no-model' }); }
          const keepAll = (text: string): Promise<string | undefined> => keepText(ctx, record.id, text);
          const nothing = { artifact: viewOf(record) };
          // what waits to go on, was only a sample or was stopped is not half written
          if (args.saveTo === undefined || args.sample !== undefined || done.waiting !== undefined || ctx.signal.aborted || done.answers.size === 0) {
            const words = args.saveTo === undefined ? undefined : { words: 'nothing saved to the sheet yet', all: false };
            const result = { ...await resultOf(done, asked, { blank, one: per, ...(words === undefined || args.sample !== undefined ? {} : { saved: words }), keep: keepAll }), ...nothing };
            return ctx.signal.aborted ? ctx.cancelled({ partial: result }) : ctx.done(result);
          }
          return saveAnswers(ctx, { id: record.id, title: record.value.title, was: read.book, plan, asked, done, keep: keepAll });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_read: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'sheet');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const evaluated = evaluatedOf(record.value.source);
          if ('problem' in evaluated) { return ctx.invalid([{ path: 'id', message: `${evaluated.problem} Fix it with artifacts/rewrite.` }]); }
          const grid = readGrid(evaluated, args.range, args.show ?? 'values', args.sheet);
          if (!grid.ok) { return ctx.invalid([{ path: args.range === undefined ? 'sheet' : 'range', message: grid.problem }]); }
          return ctx.done({ artifact: viewOf(record), sheet: grid.sheet, range: grid.range, grid: grid.grid, errors: grid.errors, ...(grid.more === undefined ? {} : { more: grid.more }) });
        },
      },
      sheet_set: { run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => setCells(book, args.range, CellRows.parse(args.values), args.sheet)), undo: (payload, ctx) => restore(ctx.data, payload) },
      sheet_clear: { run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => clearRange(book, args.range, args.formats ?? false, args.sheet)), undo: (payload, ctx) => restore(ctx.data, payload) },
      sheet_fill: { run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'to', (book) => fillRange(book, args.from, args.to, args.sheet)), undo: (payload, ctx) => restore(ctx.data, payload) },
      sheet_rows: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'at', (book) => restructure(book, args.sheet, 'row', args.at, (args.count ?? 1) * (args.action === 'insert' ? 1 : -1))),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_cols: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'at', (book) => {
          if (!/^[A-Za-z]{1,3}$/.test(args.at)) { return { ok: false, problem: `"${args.at}" is not a column letter (A, B, AA).` }; }
          return restructure(book, args.sheet, 'col', colNumber(args.at), (args.count ?? 1) * (args.action === 'insert' ? 1 : -1));
        }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_format: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => {
          const { id: _id, range, reset, width, height, sheet, expect: _expect, ...look } = args;
          const fields = CellFormat.parse(Object.fromEntries(Object.entries(look).filter(([, value]) => value !== undefined)));
          let changed: Changed = { ok: true, book, changed: 0 };
          if (Object.keys(fields).length > 0 || reset === true) { changed = formatRange(book, range, fields, reset ?? false, sheet); }
          if (changed.ok && width !== undefined) {
            const widened = setWidths(changed.book, range, width, sheet);
            changed = widened.ok ? { ...widened, changed: changed.changed + widened.changed } : widened;
          }
          if (changed.ok && height !== undefined) {
            const raised = setHeights(changed.book, range, height, sheet);
            changed = raised.ok ? { ...raised, changed: changed.changed + raised.changed } : raised;
          }
          if (changed.ok && changed.changed === 0) { return { ok: false, problem: 'Nothing to change: give a format field (format, bold, fill, border…), reset, width or height.' }; }
          return changed;
        }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_sheets: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'name', (book) => {
          switch (args.action) {
            case 'add': return args.name === undefined ? { ok: false, problem: 'add needs the new sheet\'s name.' } : addSheet(book, args.name, args.after);
            case 'rename': return args.name === undefined || args.to === undefined ? { ok: false, problem: 'rename needs name (the sheet) and to (its new name).' } : renameSheet(book, args.name, args.to);
            case 'remove': return args.name === undefined ? { ok: false, problem: 'remove needs the sheet\'s name.' } : removeSheet(book, args.name);
            case 'freeze': return setFrozen(book, args.name, args.rows, args.cols);
          }
        }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_name: { run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'name', (book) => defineName(book, args.name, args.ref)), undo: (payload, ctx) => restore(ctx.data, payload) },
      sheet_sort: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => sortRange(book, evaluate(book), args.range, args.by, args.header ?? true, args.sheet)),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_chart: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => {
          if (args.remove !== true && args.range === undefined) { return { ok: false, problem: 'Give the range the chart draws (Budget!A1:C13), header row first.' }; }
          const look = {
            ...(args.colors === undefined ? {} : { colors: args.colors }), ...(args.legend === undefined ? {} : { legend: args.legend }),
            ...(args.axis === undefined ? {} : { axis: args.axis }), ...(args.labels === undefined ? {} : { labels: args.labels }),
          };
          return setChart(book, args.sheet, { title: args.title, range: args.range ?? 'A1', type: args.type ?? 'bar', ...look }, args.remove === true);
        }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_check: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'sheet');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const checked = checkSheet(record.value.source);
          const result = checkOf(checked.problems, s.ARTIFACTS_CHECK_PROBLEMS);
          const assertions = checked.evaluated === undefined ? [] : checkAssertions(checked.evaluated, (args.assertions ?? []).map((assertion) => ({
            cell: assertion.cell, equals: assertion.equals === undefined ? undefined : CellInput.parse(assertion.equals), notError: assertion.notError,
            between: assertion.between === undefined ? undefined : [assertion.between[0] ?? 0, assertion.between[1] ?? 0] as const,
          })));
          return ctx.done({ check: result, assertions });
        },
      },
      sheet_table: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'sheet');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const evaluated = evaluatedOf(record.value.source);
          if ('problem' in evaluated) { return ctx.invalid([{ path: 'id', message: evaluated.problem }]); }
          const table = rangeTable(evaluated, args.range, args.header ?? true, args.categories === true);
          if (!table.ok) { return ctx.invalid([{ path: 'range', message: table.problem }]); }
          return ctx.done(table.table);
        },
      },
      sheet_layout: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'sheet', (book) => layoutSheet(book, args.sheet, args)),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_rule: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'rule', (book) => {
          const rule = args.rule === undefined ? undefined : SheetRule.safeParse(args.rule);
          if (rule !== undefined && !rule.success) { return { ok: false, problem: `The rule doesn't read: ${rule.error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || 'rule'}: ${issue.message}`).join('; ')}.` }; }
          return setRule(book, args.range, rule?.data, args.remove === true, args.sheet);
        }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_table_style: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => setTableStyle(book, args.range, args, args.sheet)),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_validate: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'range', (book) => {
          const { id: _id, sheet, expect: _expect, remove, ...fields } = args;
          const validation = SheetValidation.safeParse(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
          if (!validation.success) { return { ok: false, problem: `The validation doesn't read: ${validation.error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || 'validation'}: ${issue.message}`).join('; ')}.` }; }
          return setValidation(book, validation.data, remove === true, sheet);
        }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_annotate: {
        run: (args, ctx) => sheetOp(ctx, args.id, args.expect, 'cell', (book) => annotate(book, args.cell, args.note, args.link, args.sheet)),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      sheet_looks: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'sheet');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const read = readWorkbook(record.value.source);
          if (!read.ok) { return ctx.invalid([{ path: 'id', message: read.problem }]); }
          const found: { index: number; sheet: { name: string }; area?: Area } | string = args.range === undefined ? findSheet(read.book, args.sheet) : findRange(read.book, args.range, args.sheet);
          if (typeof found === 'string') { return ctx.invalid([{ path: args.range === undefined ? 'sheet' : 'range', message: found }]); }
          const looks = sheetRuleLooks(read.book, found.index, found.area);
          return ctx.done({ sheet: found.sheet.name, cells: [...looks].map(([cell, look]) => ({ cell, ...look })) });
        },
      },
      // ─── Decks ───
      deck_outline: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'deck');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          return ctx.done({ artifact: viewOf(record), ...deckOutline(record.value.source) });
        },
      },
      deck_eval: {
        run: (args, ctx) => evalPages(args, ctx, {
          fn: 'deck_eval', kind: 'deck', one: 'slide', what: args.kind === 'slide' ? 'slide of a presentation, as Markdown with its speaker notes' : 'picture of a slide of a presentation', pictures: args.kind === 'slide-image',
          items: (source, outside) => deckItems(source, args.kind, args, outside),
        }),
      },
      deck_read_slide: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'deck');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const read = readSlide(record.value.source, args.slide);
          if (!read.ok) { return ctx.invalid([{ path: 'slide', message: read.problem }]); }
          return ctx.done({ slide: read.slide.id, layout: read.slide.layout, markdown: read.slide.markdown, notes: read.slide.notes, version: record.version, ...read.slide.style });
        },
      },
      deck_replace_slide: {
        run: (args, ctx) => deckOp(ctx, args.id, args.expect, 'slide', (source) => deckChange(replaceSlide(source, args.slide, {
          ...(args.markdown === undefined ? {} : { markdown: args.markdown }), ...(args.layout === undefined ? {} : { layout: args.layout }), ...(args.notes === undefined ? {} : { notes: args.notes }),
          background: args.background, dim: args.dim, color: args.color, align: args.align,
        }))),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      deck_rewrite: {
        run: (args, ctx) => rewritePieces(args, ctx, { fn: 'deck_rewrite', kind: 'deck', one: 'slide', pieces: (source) => deckPieces(source, args, args.notes === true), put: putSlides }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      deck_insert_slide: {
        async run(args, ctx) {
          let slide = '';
          const written = await deckWrite(ctx, args.id, args.expect, (source) => deckChange(insertSlide(source, args.after, {
            markdown: args.markdown, ...(args.layout === undefined ? {} : { layout: args.layout }), ...(args.notes === undefined ? {} : { notes: args.notes }), id: args.slide,
            background: args.background, dim: args.dim, color: args.color, align: args.align,
          }), (edit) => { slide = edit.id; }));
          if (typeof written === 'string') { return ctx.invalid([{ path: 'after', message: written }]); }
          return ctx.done({ ...written.written, slide }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      deck_move_slide: { run: (args, ctx) => deckOp(ctx, args.id, args.expect, 'slide', (source) => deckChange(moveSlide(source, args.slide, args.after))), undo: (payload, ctx) => restore(ctx.data, payload) },
      deck_remove_slide: { run: (args, ctx) => deckOp(ctx, args.id, args.expect, 'slide', (source) => deckChange(removeSlide(source, args.slide))), undo: (payload, ctx) => restore(ctx.data, payload) },
      deck_notes: { run: (args, ctx) => deckOp(ctx, args.id, args.expect, 'slide', (source) => deckChange(setSlideNotes(source, args.slide, args.notes))), undo: (payload, ctx) => restore(ctx.data, payload) },
      deck_style: {
        run: (args, ctx) => deckOp(ctx, args.id, args.expect, 'id', (source) => deckChange(setDeckStyle(source, {
          title: args.title, theme: args.theme, size: args.size, accent: args.accent, background: args.background, text: args.text, font: args.font, headingFont: args.headingFont, scale: args.scale,
        }))),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      deck_brand: {
        run: (args, ctx) => deckOp(ctx, args.id, args.expect, 'id', (source) => deckChange(setDeckBrand(source, { footer: args.footer, numbers: args.numbers, logo: args.logo, logoAt: args.logoAt, skipTitle: args.skipTitle }))),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      // ─── Pages ───
      page_outline: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'page');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          return ctx.done({ artifact: viewOf(record), ...pageOutline(record.value.source) });
        },
      },
      page_read: {
        async run(args, ctx) {
          const record = await loadKind(ctx.data, args.id, 'page');
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          const read = readElements(record.value.source, args.selector, args.limit ?? 10);
          if (!read.ok) { return ctx.invalid([{ path: 'selector', message: read.problem }]); }
          return ctx.done({ total: read.total, matches: read.matches, version: record.version });
        },
      },
      page_edit: {
        async run(args, ctx) {
          let changed = 0;
          const written = await kindWrite(ctx, args.id, args.expect, 'page', (source) => {
            const edit = editElements(source, args.selector, {
              action: args.action, ...(args.html === undefined ? {} : { html: args.html }), ...(args.name === undefined ? {} : { name: args.name }),
              ...(args.value === undefined ? {} : { value: args.value }), ...(args.all === undefined ? {} : { all: args.all }),
            });
            if (!edit.ok) { return edit.problem; }
            changed = edit.changed;
            return { source: edit.source };
          });
          if (typeof written === 'string') { return ctx.invalid([{ path: 'selector', message: written }]); }
          return ctx.done({ ...written.written, changed }, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_outline: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          if (record.value.kind !== 'document') { return ctx.invalid([{ path: 'id', message: `${args.id} is a ${record.value.kind}; outlines are for documents (artifacts/diagram_outline for diagrams).` }]); }
          const found = outline(record.value.source);
          const details = outlineDetails(record.value.source);
          return ctx.done({ artifact: viewOf(record), ...(found.title === undefined ? {} : { title: found.title }), words: found.words, preamble: found.preamble, sections: found.sections.map((section, index) => ({ n: index + 1, ...section, ...details.sections[index] })), ...(details.labels.length === 0 ? {} : { labels: details.labels }) });
        },
      },
      doc_eval: {
        run: (args, ctx) => evalPages(args, ctx, {
          fn: 'doc_eval', kind: 'document', one: args.kind === 'section' ? 'section' : 'page', pictures: args.kind === 'page-image',
          what: args.kind === 'section' ? 'section of a document, as Markdown' : args.kind === 'page' ? 'printed page of a document, as text' : 'picture of a printed page of a document',
          items: (source, outside) => docItems(source, args.kind, args, outside, ctx.signal),
        }),
      },
      doc_read_section: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          if (record.value.kind !== 'document') { return ctx.invalid([{ path: 'id', message: `${args.id} is a ${record.value.kind}, not a document.` }]); }
          const read = readSection(record.value.source, args.section, args.children ?? true);
          if (!read.ok) { return ctx.invalid([{ path: 'section', message: read.problem }]); }
          return ctx.done({ section: args.section, markdown: read.markdown, words: wordCount(read.markdown), version: record.version });
        },
      },
      doc_replace_section: {
        async run(args, ctx) {
          let problem: string | undefined;
          const written = await change(ctx, args.id, args.expect, 'document', (value) => {
            const done = replaceSection(value.source, args.section, args.markdown, args.keepHeading ?? true);
            if (!done.ok) { problem = done.problem; return done.problem; }
            return { source: done.source };
          });
          if (typeof written === 'string') { return ctx.invalid([{ path: problem === undefined ? 'id' : 'section', message: written }]); }
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_rewrite: {
        run: (args, ctx) => rewritePieces(args, ctx, { fn: 'doc_rewrite', kind: 'document', one: 'section', pieces: (source) => docPieces(source, args), put: putSections }),
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_insert: {
        async run(args, ctx) {
          let problem: string | undefined;
          const written = await change(ctx, args.id, args.expect, 'document', (value) => {
            const done = insertAfter(value.source, args.after, args.markdown);
            if (!done.ok) { problem = done.problem; return done.problem; }
            return { source: done.source };
          });
          if (typeof written === 'string') { return ctx.invalid([{ path: problem === undefined ? 'id' : 'after', message: written }]); }
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_style: {
        async run(args, ctx) {
          const { id, expect, remove, ...set } = args;
          const style = { ...set, ...Object.fromEntries((remove ?? []).map((key) => [key, null])) };
          let failed: { path: string } | undefined;
          const written = await change(ctx, id, expect, 'document', (value) => {
            const done = setDocStyle(value.source, style);
            if (!done.ok) { failed = { path: done.key ?? 'id' }; return done.problem; }
            return { source: done.source };
          });
          if (typeof written === 'string') { return ctx.invalid([{ path: failed?.path ?? 'id', message: written }]); }
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      doc_move_section: {
        async run(args, ctx) {
          let problem: string | undefined;
          const written = await change(ctx, args.id, args.expect, 'document', (value) => {
            const done = moveSection(value.source, args.section, args.after);
            if (!done.ok) { problem = done.problem; return done.problem; }
            return { source: done.source };
          });
          if (typeof written === 'string') { return ctx.invalid([{ path: problem === undefined ? 'id' : 'section', message: written }]); }
          return ctx.done(written.written, { undo: written.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      diagram_outline: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.id);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'id', message: record }]); }
          if (record.value.kind !== 'diagram') { return ctx.invalid([{ path: 'id', message: `${args.id} is a ${record.value.kind}, not a diagram.` }]); }
          return ctx.done({ artifact: viewOf(record), ...diagramOutline(record.value.source) });
        },
      },
    },
  };
}
