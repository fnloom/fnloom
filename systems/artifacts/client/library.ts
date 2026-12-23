/**
 * The artifacts client's logic, apart from any component: links to the Artifacts page, what the card and the page say
 * about a check, the Markdown a preview draws (a diagram fenced, a widget left for its own view), a deck's slides as
 * the browser splits them, the page's reads (the person's artifacts and the shared library through the hub's records,
 * read fns run as the person: versions, diff, export, render, widgets/draw) and its writes (rewrite, revert, a sheet's
 * cells, share and copy as the person's own runs, so the hub's checks apply and each can be undone from its run). Every output read from the
 * hub is parsed, never assumed.
 */
import { Json, QualifiedName, RecordId, ResourceUri, jsonOf, systemPagePath, type DataRecord, type ReadFnArgs, type RecordGet, type RecordPage, type RecordQuery } from '@fnloom/core';
import type { PageHost, RunOutcome } from '@fnloom/sdk';
import { imageEmbeds, resolveImageEmbeds } from '@fnloom/system-images';
import { z } from 'zod';
import type { Look } from '../shared/deck-look.ts';
import type { DocumentReader } from './document-frame.ts';
import { readFront, slideView, type SlideView, type ViewBrand } from './deck-view.ts';
import { LIBRARY_PAGE, splitFences, readWidgetFence, TEMPLATE_USES, type TemplateValue, type ArtifactKind, type CellInput, type ArtifactValue, type CheckResult, type DocPiece, type ExportFormat, type WidgetEmbed } from '../shared/index.ts';

/** The type the page reads. */
export const ARTIFACT_TYPE = QualifiedName.parse('artifacts/Artifact');
/** The shared library's type. */
export const SHARED_TYPE = QualifiedName.parse('artifacts/SharedArtifact');

/** Which library the page shows. */
export type LibraryScope = 'mine' | 'shared';

/** The Artifacts page, or one artifact on it. */
export function libraryHref(id?: string): string {
  return systemPagePath('artifacts', LIBRARY_PAGE, id === undefined ? [] : [id]);
}

/** A check in a few words: "No problems", "2 errors, 1 warning". */
export function checkLine(check: Pick<CheckResult, 'errors' | 'warnings'>): string {
  if (check.errors === 0 && check.warnings === 0) { return 'No problems'; }
  const parts = [
    ...(check.errors === 0 ? [] : [`${String(check.errors)} ${check.errors === 1 ? 'error' : 'errors'}`]),
    ...(check.warnings === 0 ? [] : [`${String(check.warnings)} ${check.warnings === 1 ? 'warning' : 'warnings'}`]),
  ];
  return parts.join(', ');
}

const KIND_LABELS: Readonly<Record<ArtifactKind, string>> = { document: 'Document', diagram: 'Diagram', sheet: 'Sheet', deck: 'Deck', page: 'Page' };

/** A kind in words. */
export function kindLabel(kind: ArtifactKind): string {
  return KIND_LABELS[kind];
}

/** One download: its format, its words, and for a document's Markdown whether it is the source as it is kept. */
export interface DownloadChoice {
  /** Its name among the kind's downloads. */
  readonly id: string;
  readonly format: ExportFormat;
  readonly label: string;
  readonly markdown?: 'source';
}

/** Office's own template files, by the kind that makes each. */
const OFFICE: Readonly<Partial<Record<ArtifactKind, DownloadChoice>>> = {
  document: { id: 'dotx', format: 'dotx', label: 'Word template' }, deck: { id: 'potx', format: 'potx', label: 'PowerPoint template' }, sheet: { id: 'xltx', format: 'xltx', label: 'Excel template' },
};

/** The downloads a kind offers, in the order shown; a template's start with its Office template file. */
export function downloadsOf(kind: ArtifactKind, template = false): DownloadChoice[] {
  const office = template ? OFFICE[kind] : undefined;
  const plain = [...(office === undefined ? [] : [office]), ...formatsShown(kind).map(({ format, label }): DownloadChoice => ({ id: format, format, label }))];
  return kind === 'document' ? [...plain, { id: 'md-source', format: 'md', label: 'Markdown (source)', markdown: 'source' }] : plain;
}

function formatsShown(kind: ArtifactKind): Array<{ format: ExportFormat; label: string }> {
  switch (kind) {
    case 'diagram': return [{ format: 'svg', label: 'SVG' }, { format: 'png', label: 'PNG' }, { format: 'pdf', label: 'PDF' }, { format: 'mmd', label: 'Mermaid' }];
    case 'sheet': return [{ format: 'xlsx', label: 'Excel' }, { format: 'csv', label: 'CSV' }, { format: 'png', label: 'PNG' }, { format: 'json', label: 'JSON' }];
    case 'deck': return [{ format: 'pptx', label: 'PowerPoint' }, { format: 'pdf', label: 'PDF' }, { format: 'html', label: 'HTML' }, { format: 'md', label: 'Markdown' }];
    case 'page': return [{ format: 'html', label: 'HTML' }, { format: 'pdf', label: 'PDF' }, { format: 'png', label: 'PNG' }];
    case 'document': return [{ format: 'pdf', label: 'PDF' }, { format: 'docx', label: 'Word' }, { format: 'html', label: 'HTML' }, { format: 'md', label: 'Markdown' }];
  }
}

/** One slide as the browser shows it: its id, layout, Markdown (directives taken out), notes and how it is laid out. */
export interface PreviewSlide {
  readonly id: string;
  readonly layout: string;
  readonly markdown: string;
  readonly notes: string;
  readonly view: SlideView;
}

/** A deck's look from its front matter, as the preview draws it. */
export interface PreviewDeck {
  readonly theme: string;
  readonly size: string;
  readonly look: Look;
  readonly brand: ViewBrand;
  readonly slides: PreviewSlide[];
}

const DIRECTIVE = /^\s*<!--\s*(slide|layout|notes|column|background|dim|color|align)\s*:?([\s\S]*?)-->\s*$/;

/**
 * A deck split into slides the way the server reads it: front matter first, slides between lines that are only ---
 * (outside code fences), and the directive comments (slide id, layout, notes, column) taken out of each body.
 */
export function deckSlides(source: string): PreviewDeck {
  let body = source.replace(/\r\n/g, '\n');
  let theme = 'light';
  let size = '16:9';
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(body);
  const read = readFront(front?.[1] ?? '');
  if (front !== null) {
    theme = /^theme:\s*["']?(\w+)/m.exec(front[1] ?? '')?.[1] ?? theme;
    size = /^size:\s*["']?(\d+:\d+)/m.exec(front[1] ?? '')?.[1] ?? size;
    body = body.slice(front[0].length);
  }
  const chunks: string[][] = [[]];
  let fence = '';
  for (const line of body.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined) { fence = fence === '' ? marker : (line.trim().startsWith(fence) ? '' : fence); }
    if (fence === '' && line.trim() === '---') { chunks.push([]); continue; }
    chunks[chunks.length - 1]?.push(line);
  }
  const slides = chunks.map((lines, index): PreviewSlide => {
    let id = `s${String(index + 1)}`;
    let layout = 'content';
    const notes: string[] = [];
    const style: Record<string, string> = {};
    const raw = lines.join('\n').replace(/<!--([\s\S]*?)-->/g, (comment) => {
      const directive = DIRECTIVE.exec(comment);
      if (directive === null || directive[1] === 'column') { return comment; }
      const value = (directive[2] ?? '').trim();
      if (directive[1] === 'slide') { id = value || id; }
      if (directive[1] === 'layout') { layout = value || layout; }
      if (directive[1] === 'notes') { notes.push(value); }
      if (directive[1] === 'background' || directive[1] === 'dim' || directive[1] === 'color' || directive[1] === 'align') { style[directive[1]] = value; }
      return '';
    });
    const text = raw.replace(/<!--\s*column\s*-->/g, '\n\n');
    return { id, layout, markdown: text.trim(), notes: notes.join('\n'), view: slideView(raw.trim(), layout, style, read.look) };
  }).filter((slide) => slide.markdown !== '' || slide.notes !== '');
  return { theme, size, look: read.look, brand: read.brand, slides };
}

/** One piece a preview draws: Markdown (with Mermaid fences the app draws), or a widget to run. */
export type PreviewPiece = { readonly kind: 'markdown'; readonly text: string } | { readonly kind: 'widget'; readonly embed: WidgetEmbed; readonly key: string } | { readonly kind: 'problem'; readonly text: string };

/** What a preview draws for a source: a diagram as one Mermaid fence, a document split at its widgets. */
export function previewPieces(kind: ArtifactKind, source: string): PreviewPiece[] {
  if (kind === 'diagram') { return [{ kind: 'markdown', text: `\`\`\`mermaid\n${source}\n\`\`\`` }]; }
  // front matter shows as its title, not as a code block
  const body = source.replace(/^---\n[\s\S]*?\n---\n/, (front) => {
    const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(front)?.[1];
    return title === undefined ? '' : `# ${title}\n\n`;
  });
  return splitFences(body, ['widget']).map((piece: DocPiece, index): PreviewPiece => {
    if (piece.kind === 'text') { return { kind: 'markdown', text: piece.text }; }
    const read = readWidgetFence(piece.body);
    return read.ok ? { kind: 'widget', embed: read.embed, key: `${String(index)}:${piece.body}` } : { kind: 'problem', text: read.problem };
  });
}

/** An artifact's value as the page reads it from a record. */
const StoredValue = z.object({
  kind: z.enum(['document', 'diagram', 'sheet', 'deck', 'page']),
  title: z.string(),
  about: z.string(),
  source: z.string(),
  text: z.string(),
  tags: z.array(z.string()),
  chat: z.string().optional(),
  madeBy: z.string().optional(),
  errors: z.number(),
  warnings: z.number(),
  sharedFrom: z.string().optional(),
  sharedBy: z.string().optional(),
  template: z.object({ slots: Json.optional(), guide: z.string().optional(), uses: z.enum(TEMPLATE_USES), category: z.string().optional(), preview: Json.optional() }).optional(),
  madeFrom: z.object({ template: z.string(), version: z.number(), values: Json.optional() }).optional(),
});

/** A stored template's settings, without the ones it doesn't have. */
function settingsOf({ slots, guide, uses, category, preview }: NonNullable<z.infer<typeof StoredValue>['template']>): TemplateValue {
  return {
    uses, ...(slots === undefined ? {} : { slots }), ...(guide === undefined ? {} : { guide }), ...(category === undefined ? {} : { category }), ...(preview === undefined ? {} : { preview }),
  };
}

/** An artifact as the page shows it: its record, value and version, and for a shared copy, who shared it. */
export interface Opened {
  readonly id: string;
  readonly version: number;
  readonly value: ArtifactValue;
  readonly updatedAt: number;
  readonly shared?: { readonly from: string; readonly by: string };
}

/** A record as the page shows it, when it is an artifact. */
export function openedOf(record: DataRecord): Opened | undefined {
  const parsed = StoredValue.safeParse(record.value);
  if (!parsed.success) { return undefined; }
  const { chat, madeBy, sharedFrom, sharedBy, template, madeFrom, ...rest } = parsed.data;
  const value: ArtifactValue = { ...rest, ...(chat === undefined ? {} : { chat }), ...(madeBy === undefined ? {} : { madeBy }),
    ...(template === undefined ? {} : { template: settingsOf(template) }),
    ...(madeFrom === undefined ? {} : { madeFrom: { template: madeFrom.template, version: madeFrom.version, ...(madeFrom.values === undefined ? {} : { values: madeFrom.values }) } }),
  };
  const shared = sharedFrom === undefined || sharedBy === undefined ? {} : { shared: { from: sharedFrom, by: sharedBy } };
  return { id: record.id, version: record.version, value, updatedAt: record.updatedAt, ...shared };
}

/** The hub calls the page makes, as `host.hub` gives them. */
export interface LibraryHub {
  records(query: RecordQuery): Promise<RecordPage>;
  record(query: RecordGet): Promise<{ record?: DataRecord | undefined }>;
  readFn(call: ReadFnArgs): Promise<Json>;
  download(query: { uri: ResourceUri }): Promise<{ url: string; mime: string; size: number }>;
  run(fn: QualifiedName, args: Json): Promise<RunOutcome>;
}

/** The page's hub calls, from its host. */
export function libraryHub(host: Pick<PageHost, 'hub' | 'runs'>): LibraryHub {
  let runs: ReturnType<PageHost['runs']> | undefined;
  const records = host.hub.caller('records');
  const record = host.hub.caller('record');
  const readFn = host.hub.caller('readFn');
  const download = host.hub.caller('downloadResource');
  return {
    records: (query) => records.call(query),
    record: (query) => record.call(query),
    readFn: (call) => readFn.call(call),
    download: (query) => download.call(query),
    run: (fn, args) => {
      runs ??= host.runs({ title: () => 'Artifacts' });
      return runs.run(fn, args);
    },
  };
}

/** One version as the page lists it. */
export interface VersionRow {
  readonly version: number;
  readonly change: string;
  readonly at: number;
  readonly title: string;
  readonly size: number;
}

const Versions = z.object({ items: z.array(z.object({ version: z.number(), change: z.string(), at: z.union([z.number(), z.string()]), title: z.string(), size: z.number() })) });
const Diff = z.object({ diff: z.string() });
const Rendered = z.object({ images: z.array(z.object({ uri: ResourceUri, width: z.number(), height: z.number() })), pages: z.number() });
const Previewed = z.object({ html: z.string(), fonts: z.array(z.object({ name: z.string(), css: z.string().optional() })) });
const Exported = z.object({ uri: ResourceUri, name: z.string() });
const Problem = z.object({ severity: z.enum(['error', 'warning']), message: z.string(), line: z.number().optional(), where: z.string().optional() });
const Written = z.object({ artifact: z.object({ version: z.number() }), check: z.object({ ok: z.boolean(), errors: z.number(), warnings: z.number(), problems: z.array(Problem) }) });
const Applied = z.object({ applied: z.array(z.string()), skipped: z.array(z.string()) });
/** A look that was put on an artifact. */
export interface LookPut { readonly ok: true; readonly version: number; readonly check: CheckResult; readonly applied: readonly string[]; readonly skipped: readonly string[] }
const Drawn = z.object({ title: z.string(), problem: z.string().optional() });
const Shared = z.object({ shared: z.object({ id: z.string() }), updated: z.boolean() });
const Copied = z.object({ artifact: z.object({ id: z.string() }) });
const DrawnResult = z.object({ result: z.record(z.string(), z.custom<Json>(() => true)) });
const ImageRead = z.object({ uri: z.string() });
const RuleLookRow = z.object({
  cell: z.string(), fill: z.string().optional(), color: z.string().optional(), bold: z.boolean().optional(), italic: z.boolean().optional(),
  icon: z.object({ glyph: z.string(), color: z.string() }).optional(), bar: z.object({ color: z.string(), value: z.number() }).optional(),
});
/** One cell's look under a sheet's rules. */
export type RuleLookRow = z.infer<typeof RuleLookRow>;
const Looks = z.object({ cells: z.array(RuleLookRow) });

/** A fn by name. */
const fnName = (name: string): QualifiedName => QualifiedName.parse(name);

/** The fn that makes an artifact from a template (the page runs it, or starts a chat with it). */
export const FROM_TEMPLATE = fnName('artifacts/from_template');

/** Reads a read fn's output as the person, outside any chat. */
export type QuietRead = (fn: QualifiedName, args: Record<string, Json>) => Promise<Json>;

async function withImages(read: QuietRead, source: string): Promise<string> {
  const embeds = imageEmbeds(source);
  if (embeds.length === 0) { return source; }
  const found = new Map<string, string>();
  await Promise.all(embeds.map(async (embed) => {
    const image = ImageRead.safeParse(await read(fnName('images/read'), { image: embed.id }).catch(() => null));
    if (image.success) { found.set(embed.id, image.data.uri); }
  }));
  return resolveImageEmbeds(source, (id) => found.get(id));
}

/** The fonts documents are set in, by name, kept while the app is open: each is sent once. */
const fontStyles = new Map<string, string>();

/** A reader of documents over a quiet read: their library images found, then written by the hub (`artifacts/preview`). */
export function documentReader(read: QuietRead): DocumentReader {
  return async (source) => {
    const { html, fonts } = Previewed.parse(await read(fnName('artifacts/preview'), { source: await withImages(read, source), have: [...fontStyles.keys()] }));
    for (const { name, css } of fonts) { if (css !== undefined) { fontStyles.set(name, css); } }
    return { html, fonts: fonts.map(({ name }) => fontStyles.get(name) ?? '') };
  };
}

/** A page of a document (or a slide, a diagram, a sheet) as a picture, its size in pixels, and how many pages there are. */
export interface RenderedPage {
  readonly uri: ResourceUri;
  readonly pages: number;
  readonly width: number;
  readonly height: number;
}

/** Runs a widget live: its result for the app's result view, or why it can't be drawn. */
export type WidgetDraw = (embed: WidgetEmbed) => Promise<{ result: Json; title: string } | { problem: string }>;

/** The page's reads and writes, over its hub calls. */
export class Library {
  readonly #hub: LibraryHub;

  constructor(hub: LibraryHub) {
    this.#hub = hub;
  }

  /** The person's artifacts (or the shared library), newest change first, or the best matches for some words. */
  async list(search: string, kind: ArtifactKind | '', scope: LibraryScope = 'mine'): Promise<Opened[]> {
    const words = search.trim();
    const page = await this.#hub.records({
      type: scope === 'shared' ? SHARED_TYPE : ARTIFACT_TYPE, ...(words === '' ? {} : { search: words }),
      query: { filters: kind === '' ? [] : [{ field: 'kind', op: 'is', value: kind }], limit: 50 },
    });
    return page.items.map(openedOf).filter((opened): opened is Opened => opened !== undefined);
  }

  // ── Templates ──

  /** The person's templates and the shared library's, newest change first (or the best matches); a shared copy of one's own is left out. */
  async templates(search: string, kind: ArtifactKind | ''): Promise<Opened[]> {
    const words = search.trim();
    const query = { filters: [{ field: 'isTemplate', op: 'is' as const, value: true }, ...(kind === '' ? [] : [{ field: 'kind', op: 'is' as const, value: kind }])], limit: 50 };
    const pages = await Promise.all([ARTIFACT_TYPE, SHARED_TYPE].map((type) => this.#hub.records({ type, ...(words === '' ? {} : { search: words }), query })));
    const all = pages.flatMap((page) => page.items).map(openedOf).filter((opened): opened is Opened => opened?.value.template !== undefined);
    const have = new Set(all.map((opened) => opened.id));
    return all.filter((opened) => opened.shared === undefined || !have.has(opened.shared.from));
  }

  /** Make an artifact from a template with these values; its id, or why not. */
  async fromTemplate(template: string, title: string, values: Json): Promise<{ ok: true; id: string } | { ok: false; problem: string }> {
    const outcome = await this.#hub.run(FROM_TEMPLATE, { template, title, values, fill: 'values' });
    if (!outcome.ok) { return { ok: false, problem: outcome.problem }; }
    const made = Copied.safeParse(outcome.output);
    return made.success ? { ok: true, id: made.data.artifact.id } : { ok: false, problem: 'The template gave no artifact.' };
  }

  /** Set an artifact's template settings (null: no longer a template) against the version read. */
  async setTemplate(id: string, template: TemplateValue | null, expect: number): Promise<{ ok: true; version: number; check: CheckResult } | { ok: false; problem: string }> {
    return this.#written(await this.#hub.run(fnName('artifacts/template_set'), { id, template: template === null ? null : jsonOf(template), expect }));
  }

  /** Put a template's look on an artifact, against the version read; what changed and what was left, or why not. */
  async applyLook(id: string, from: string, expect: number): Promise<LookPut | { ok: false; problem: string }> {
    const outcome = await this.#hub.run(fnName('artifacts/apply_look'), { id, from, expect });
    const written = this.#written(outcome);
    if (!written.ok || !outcome.ok) { return written.ok ? { ok: false, problem: 'The look gave no result.' } : written; }
    const { applied, skipped } = Applied.parse(outcome.output);
    return { ...written, applied, skipped };
  }

  /** One artifact (the person's own, else a shared copy), or undefined when it is gone (or the id isn't one). */
  async open(id: string): Promise<Opened | undefined> {
    const parsed = RecordId.safeParse(id);
    if (!parsed.success) { return undefined; }
    const own = await this.#hub.record({ type: ARTIFACT_TYPE, id: parsed.data });
    if (own.record !== undefined) { return openedOf(own.record); }
    const shared = await this.#hub.record({ type: SHARED_TYPE, id: parsed.data });
    return shared.record === undefined ? undefined : openedOf(shared.record);
  }

  /** Set one cell of a sheet (null clears it) against the version read; the new version and check, or why not. */
  async setCell(id: string, sheet: string, cell: string, input: CellInput | null, expect: number): Promise<{ ok: true; version: number; check: CheckResult } | { ok: false; problem: string }> {
    return this.#written(await this.#hub.run(fnName('artifacts/sheet_set'), { id, sheet, range: cell, values: [[input]], expect }));
  }

  /** Share a copy into the shared library; the shared copy's id. */
  async share(id: string): Promise<{ ok: true; id: string; updated: boolean } | { ok: false; problem: string }> {
    const outcome = await this.#hub.run(fnName('artifacts/share'), { id });
    if (!outcome.ok) { return { ok: false, problem: outcome.problem }; }
    const shared = Shared.safeParse(outcome.output);
    return shared.success ? { ok: true, id: shared.data.shared.id, updated: shared.data.updated } : { ok: false, problem: 'The share gave no copy.' };
  }

  /** Make the person's own copy; its id. */
  async copy(id: string): Promise<{ ok: true; id: string } | { ok: false; problem: string }> {
    const outcome = await this.#hub.run(fnName('artifacts/copy'), { id });
    if (!outcome.ok) { return { ok: false, problem: outcome.problem }; }
    const copied = Copied.safeParse(outcome.output);
    return copied.success ? { ok: true, id: copied.data.artifact.id } : { ok: false, problem: 'The copy gave no artifact.' };
  }

  /** A write's outcome as the page reads it. */
  #written(outcome: RunOutcome): { ok: true; version: number; check: CheckResult } | { ok: false; problem: string } {
    if (!outcome.ok) { return { ok: false, problem: outcome.problem }; }
    const written = Written.safeParse(outcome.output);
    if (!written.success) { return { ok: false, problem: 'The save gave no check.' }; }
    const { problems, ...counts } = written.data.check;
    const check: CheckResult = { ...counts, problems: problems.map(({ line, where, ...rest }) => ({ ...rest, ...(line === undefined ? {} : { line }), ...(where === undefined ? {} : { where }) })) };
    return { ok: true, version: written.data.artifact.version, check };
  }

  /** Save a new source over the version read; the run's check, or why it didn't save. */
  async save(id: string, source: string, expect: number): Promise<{ ok: true; version: number; check: CheckResult } | { ok: false; problem: string }> {
    return this.#written(await this.#hub.run(fnName('artifacts/rewrite'), { id, source, expect }));
  }

  /** Bring an earlier version back. */
  async revert(id: string, version: number): Promise<RunOutcome> {
    return this.#hub.run(fnName('artifacts/revert'), { id, version });
  }

  /** The versions, newest first. */
  async versions(id: string): Promise<VersionRow[]> {
    const output = Versions.parse(await this.#hub.readFn({ fn: fnName('artifacts/versions'), args: { id, limit: 30 } }));
    return output.items.map((row) => ({ ...row, at: typeof row.at === 'number' ? row.at : Date.parse(row.at) }));
  }

  /** What changed from a version to the current one. */
  async diff(id: string, from: number): Promise<string> {
    return Diff.parse(await this.#hub.readFn({ fn: fnName('artifacts/diff'), args: { id, from } })).diff;
  }

  /** The exact look of one page, as a picture kept as a resource. */
  async render(id: string, page: number): Promise<RenderedPage> {
    const output = Rendered.parse(await this.#hub.readFn({ fn: fnName('artifacts/render'), args: { id, page } }));
    const [first] = output.images;
    if (first === undefined) { throw new Error('No picture was drawn.'); }
    return { ...first, pages: output.pages };
  }

  /** Make a file and give its download link and name. */
  async download(id: string, { format, markdown }: Pick<DownloadChoice, 'format' | 'markdown'>): Promise<{ url: string; name: string }> {
    const output = Exported.parse(await this.#hub.readFn({ fn: fnName('artifacts/export'), args: { id, format, ...(markdown === undefined ? {} : { markdown }) } }));
    const got = await this.#hub.download({ uri: output.uri });
    return { url: got.url, name: output.name };
  }

  /**
   * A source with each library image it shows (`![…](images:<id>)`) pointing at that image's current picture, so the
   * preview draws it; an image that can't be read (gone, or the images system not there) is left as it is.
   */
  async withImages(source: string): Promise<string> {
    return withImages((fn, args) => this.#hub.readFn({ fn, args }), source);
  }

  /** Writes a document as its exports look, for the page's View. */
  documents(): DocumentReader {
    return documentReader((fn, args) => this.#hub.readFn({ fn, args }));
  }

  /** Each cell's look under a sheet's conditional formatting, evaluated by the hub (or why not). */
  async looks(id: string, sheet: string): Promise<RuleLookRow[] | { problem: string }> {
    const parsed = Looks.safeParse(await this.#hub.readFn({ fn: fnName('artifacts/sheet_looks'), args: { id, sheet } }));
    return parsed.success ? parsed.data.cells : { problem: 'The sheet\'s looks could not be read.' };
  }

  /** A widget run once, live, as its result for the app's result view (or why it can't be drawn). */
  async widget(embed: WidgetEmbed): Promise<{ result: Json; title: string } | { problem: string }> {
    const args: Record<string, Json> = { ...('widget' in embed ? { widget: embed.widget } : { spec: jsonOf(embed.spec) }), ...(embed.args === undefined ? {} : { args: embed.args }), format: 'result' };
    const output = await this.#hub.readFn({ fn: fnName('widgets/draw'), args });
    const drawn = Drawn.parse(output);
    const result = DrawnResult.safeParse(output);
    if (!result.success) { return { problem: drawn.problem ?? 'The widget could not be drawn.' }; }
    return { result: result.data.result, title: drawn.title };
  }
}
