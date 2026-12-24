/**
 * The artifacts system's shapes, as gin (the one source of each type): the kinds, the stored record, the view fns
 * return, a check's problems, and what the shared fns give back.
 */
import { g, hub, json, type Infer } from '@fnloom/sdk';

/** Every artifact kind: documents and diagrams (phase A), sheets, decks and pages (phase B). */
export const ARTIFACT_KINDS = ['document', 'diagram', 'sheet', 'deck', 'page'] as const;
/** The kinds that can be made now (every kind). */
export const BUILT_KINDS = ARTIFACT_KINDS;
export const Kind = g.enum(ARTIFACT_KINDS);
export type ArtifactKind = Infer<typeof Kind>;
/** The kinds that can be made now, as args take them. */
export const BuiltKind = g.enum(BUILT_KINDS);

/** The export formats, by kind. */
export const DOCUMENT_FORMATS = ['pdf', 'docx', 'html', 'md', 'png', 'dotx'] as const;
export const DIAGRAM_FORMATS = ['svg', 'png', 'pdf', 'mmd'] as const;
export const SHEET_FORMATS = ['xlsx', 'csv', 'png', 'json', 'xltx'] as const;
export const DECK_FORMATS = ['pdf', 'pptx', 'png', 'html', 'md', 'potx'] as const;
export const PAGE_FORMATS = ['html', 'pdf', 'png'] as const;
export const FORMATS = ['pdf', 'docx', 'html', 'md', 'png', 'svg', 'mmd', 'xlsx', 'csv', 'json', 'pptx', 'dotx', 'potx', 'xltx'] as const;
export const Format = g.enum(FORMATS);
export type ExportFormat = Infer<typeof Format>;

/** The formats a kind exports to. */
export function formatsOf(kind: ArtifactKind): readonly ExportFormat[] {
  if (kind === 'document') { return DOCUMENT_FORMATS; }
  if (kind === 'diagram') { return DIAGRAM_FORMATS; }
  if (kind === 'sheet') { return SHEET_FORMATS; }
  if (kind === 'deck') { return DECK_FORMATS; }
  return PAGE_FORMATS;
}

/** Office's own template files, each with the format it is written as. */
export const OFFICE_TEMPLATES = { dotx: 'docx', potx: 'pptx', xltx: 'xlsx' } as const satisfies Partial<Record<ExportFormat, ExportFormat>>;
export type OfficeTemplate = keyof typeof OFFICE_TEMPLATES;
export const isOfficeTemplate = (format: ExportFormat): format is OfficeTemplate => Object.hasOwn(OFFICE_TEMPLATES, format);

/** The largest source kept, in characters. */
export const MAX_SOURCE = 1_000_000;

// ── Templates ──

/** What a template gives: its content to copy, only its look, or both. */
export const TEMPLATE_USES = ['content', 'look', 'both'] as const;

/** The parts of an artifact's look: a document has page to numbering, a deck page to logo and footer, a sheet the last ones and colors. */
export const LOOK_PARTS = ['page', 'type', 'colors', 'logo', 'header', 'footer', 'numbering', 'widths', 'tables'] as const;
export const LookPartName = g.enum(LOOK_PARTS);
export type LookPart = Infer<typeof LookPartName>;

/** What makes an artifact a template. Its slots are a gin object type's definition, checked when it is set. */
export const TemplateShape = g.obj({
  slots: g.field(g.optional(json()), { docs: 'The slots, as a gin object type: a field per slot.' }),
  guide: g.field(g.optional(g.text({ maxLength: 2000 })), { docs: 'How to fill or extend it.' }),
  uses: g.enum(TEMPLATE_USES),
  category: g.optional(g.text({ maxLength: 40 })),
  preview: g.field(g.optional(json()), { docs: 'Sample values, for its picture and its check.' }),
});
export type TemplateValue = Infer<typeof TemplateShape>;

/** The template an artifact was made from: which, at which version, with which values. */
export const MadeFromShape = g.obj({ template: g.text(), version: g.num({ min: 1, whole: true }), values: g.optional(json()) });

/** The fields templates add to a stored artifact (absent on every other one, so older records read as they are). */
const templateFields = {
  template: g.optional(TemplateShape),
  /** True when it has a `template`: the field lists filter by (written by the system). */
  isTemplate: g.optional(g.bool()),
  madeFrom: g.optional(MadeFromShape),
};

/** One slot of a template, as fns list it. */
export const SlotInfo = g.obj({
  path: g.field(g.text(), { docs: 'Its path; a list\'s fields are items[].name.' }),
  type: g.enum(['text', 'markdown', 'num', 'money', 'date', 'timestamp', 'bool', 'enum', 'image', 'json', 'list', 'obj']),
  docs: g.text(),
  required: g.bool(),
});

/** A template, as `templates` lists it. */
export const TemplateInfo = g.obj({
  uses: g.enum(TEMPLATE_USES), category: g.optional(g.text()), guide: g.optional(g.text()), slots: g.list(SlotInfo),
});

/** The stored record's fields. */
const artifactFields = {
  kind: g.field(Kind, { docs: 'document (Markdown), diagram (Mermaid), sheet (JSON cells), deck (Markdown slides) or page (HTML).' }),
  title: g.text({ minLength: 1, maxLength: 200 }),
  about: g.text({ maxLength: 500 }),
  source: hub.types.LongText,
  text: hub.types.LongText,
  tags: g.list(g.text({ minLength: 1, maxLength: 40 })),
  chat: g.optional(g.text()),
  madeBy: g.optional(g.text()),
  errors: g.num({ min: 0, whole: true }),
  warnings: g.num({ min: 0, whole: true }),
  ...templateFields,
};

/** The stored record's value. */
export const ArtifactShape = g.obj(artifactFields);
export type ArtifactValue = Infer<typeof ArtifactShape>;

/** A shared copy's value: the artifact's, with the artifact it was copied from and who shared it. */
export const SharedShape = g.obj({
  ...artifactFields,
  sharedFrom: g.field(g.text({ minLength: 1 }), { docs: 'The sharer\'s own artifact it is a copy of.' }),
  sharedBy: g.field(g.text({ minLength: 1 }), { docs: 'The person who shared it.' }),
});
export type SharedValue = Infer<typeof SharedShape>;

/** An artifact as fns return it: everything but its source and search text. */
export const ArtifactView = g.obj({
  id: g.text({ minLength: 1 }),
  kind: Kind,
  title: g.text(),
  about: g.text(),
  tags: g.list(g.text()),
  version: g.num({ min: 1, whole: true }),
  updatedAt: g.timestamp(),
  chat: g.optional(g.text()),
  madeBy: g.optional(g.text()),
  errors: g.num({ min: 0, whole: true }),
  warnings: g.num({ min: 0, whole: true }),
  /** The source's length in characters. */
  size: g.num({ min: 0, whole: true }),
  /** For a copy in the shared library: the artifact it came from and who shared it. */
  shared: g.optional(g.obj({ from: g.text(), by: g.text() })),
  /** For a template: what it gives, its category and how many slots it has. */
  template: g.optional(g.obj({ uses: g.enum(TEMPLATE_USES), category: g.optional(g.text()), slots: g.num({ min: 0, whole: true }) })),
  /** For one made from a template: which, at which version. */
  madeFrom: g.optional(g.obj({ template: g.text(), version: g.num({ min: 1, whole: true }) })),
});
export type ArtifactViewValue = Infer<typeof ArtifactView>;

/** One problem a check found. */
export const ProblemShape = g.obj({
  severity: g.enum(['error', 'warning']),
  message: g.text(),
  line: g.optional(g.num({ min: 1, whole: true })),
  where: g.optional(g.text()),
});
export type Problem = Infer<typeof ProblemShape>;

/** A check: whether it is free of errors, the counts, and the first problems. */
export const Check = g.obj({
  ok: g.bool(),
  errors: g.num({ min: 0, whole: true }),
  warnings: g.num({ min: 0, whole: true }),
  problems: g.list(ProblemShape),
});
export type CheckResult = Infer<typeof Check>;

/** What every write returns: the artifact as it is now, and its check. */
export const Written = g.obj({ artifact: ArtifactView, check: Check });
export type WrittenValue = Infer<typeof Written>;

/** How a write is undone: the record as it was before (null when the write made it). */
export const Before = g.obj({ id: g.text(), value: g.nullable(ArtifactShape), also: g.field(g.optional(g.list(g.text())), { docs: 'Artifacts made along with it (the sheet an imported deck\'s charts are over), which go with it.' }) });
export type BeforeValue = Infer<typeof Before>;

/** One artifact, by id. */
export const IdArg = g.field(g.text({ minLength: 1 }), { docs: 'The artifact\'s id (rec_…), as create, list or search gave it.' });
/** The version a change is made against. */
export const ExpectArg = g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The version you read; the change is refused if someone changed it since.' });

/** A rendered page as an image the model can look at. */
export const RenderedImage = g.obj({
  uri: g.text(),
  page: g.num({ min: 1, whole: true }),
  width: g.num({ min: 1, whole: true }),
  height: g.num({ min: 1, whole: true }),
});

/** An exported file kept as a hub resource. */
export const Exported = g.obj({
  uri: g.text(),
  name: g.text(),
  mime: g.text(),
  size: g.num({ min: 0, whole: true }),
  format: Format,
});
export type ExportedValue = Infer<typeof Exported>;
