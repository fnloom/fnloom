/**
 * A plan's people-only notes as its viewer shows them (`hub/ctx_plan_knob` and the `planNotes` endpoint): the knob menu
 * and the words of each knob, what a question's notes add (why, repercussions, each option's pros, cons and
 * repercussions, pictures, files and links, comparisons, a recommendation, a park), the last knob a question's Undo
 * takes back, and a staged item beside the item it matched. Pure, so it is tested alone; the components draw it.
 */
import { RESOURCE_LINK } from '@fnloom/sdk';
import { ResourceUri } from '@fnloom/core';
import type {
  KnobUse, NoteAttachment, OptionNotes, PlanKnob, PlanKnobArgs, PlanNotesMatch, PlanNotesStaged, PlanNotesView, PlanParkKind, PlanQuestion, PlanStaged, Provenance, QualifiedName,
  QuestionNotes, RunId,
} from '@fnloom/core';
import type { IconName } from '../../ui/icons.ts';
import { FIELD_WORDS, type FieldRow } from './proposals.ts';

/** One entry of a question's knob menu: what it sends (a knob, and how it parks), its words and icon. */
export interface KnobMenuEntry {
  readonly id: string;
  readonly knob: PlanKnob;
  readonly label: string;
  readonly icon: IconName;
  readonly park?: PlanParkKind;
  readonly options?: boolean;
}

/** The knob menu, in its order: More options · Condense · Break up · Simpler · Research this more · Not now · I don't know · Recommend. */
export const KNOB_MENU: readonly KnobMenuEntry[] = [
  { id: 'more_options', knob: 'more_options', label: 'More options', icon: 'plus' },
  { id: 'condense', knob: 'condense', label: 'Condense', icon: 'minimize' },
  { id: 'break_up', knob: 'break_up', label: 'Break it up', icon: 'grid' },
  { id: 'reword', knob: 'reword', label: 'Simpler words', icon: 'edit', options: true },
  { id: 'research', knob: 'research', label: 'Research this more', icon: 'search' },
  { id: 'not_now', knob: 'park', label: 'Not now', icon: 'clock', park: 'not_now' },
  { id: 'dont_know', knob: 'park', label: 'I don\'t know yet', icon: 'info', park: 'dont_know' },
  { id: 'recommend', knob: 'recommend', label: 'Recommend', icon: 'sparkles' },
];

/** What a knob is doing, while it runs ("Writing more options…"). */
export const KNOB_DOING: Readonly<Record<PlanKnob | 'undo', string>> = {
  more_options: 'Writing more options…', condense: 'Condensing…', break_up: 'Breaking it up…', reword: 'Rewording…', research: 'Opening research…',
  park: 'Parking…', recommend: 'Thinking about it…', undo: 'Undoing…',
};

/** Each knob as Undo names it ("Undo condense"). */
export const KNOB_UNDO_WORDS: Readonly<Record<PlanKnob, string>> = {
  more_options: 'more options', condense: 'condense', break_up: 'break up', reword: 'simpler words', research: 'research', park: 'park', recommend: 'recommendation',
};

/** The args a menu entry sends for a question. */
export function knobArgs(run: RunId, question: QualifiedName, entry: Pick<KnobMenuEntry, 'knob' | 'park' | 'options'>, text?: string): PlanKnobArgs {
  const words = (text ?? '').trim();
  return {
    run, question, knob: entry.knob, ...(entry.park === undefined ? {} : { park: entry.park }), ...(entry.options === undefined ? {} : { options: entry.options }),
    ...(words === '' ? {} : { text: words }),
  };
}

/** The menu a question offers: every knob on an open question; on a parked one, "Back to deciding" instead of the parks. */
export function knobMenu(question: Pick<PlanQuestion, 'parked' | 'options'>): KnobMenuEntry[] {
  const parked = question.parked !== undefined;
  return [
    ...KNOB_MENU.filter((entry) => !(parked && entry.knob === 'park') && !(entry.knob === 'recommend' && question.options.length === 0) && !(entry.knob === 'condense' && question.options.length < 2)),
    ...(parked ? [{ id: 'unpark', knob: 'park' as const, label: 'Back to deciding', icon: 'undo' as const, park: 'none' as const }] : []),
  ];
}

/** The args that take a park back. */
export function unparkArgs(run: RunId, question: QualifiedName): PlanKnobArgs {
  return { run, question, knob: 'park', park: 'none' };
}

/** A question's notes by name, from the notes view. */
export function notesByQuestion(view: Pick<PlanNotesView, 'questions'> | undefined): ReadonlyMap<QualifiedName, QuestionNotes> {
  return new Map((view?.questions ?? []).map((one) => [one.question, one.notes]));
}

/** A staged item's words, notes and matches by name, from the notes view. */
export function notesByStaged(view: Pick<PlanNotesView, 'staged'> | undefined): ReadonlyMap<QualifiedName, PlanNotesStaged> {
  return new Map((view?.staged ?? []).map((one) => [one.name, one]));
}

/** The last knob used on a question, for its Undo ("Undo condense"), or undefined. */
export function lastKnob(notes: Pick<QuestionNotes, 'knobs'> | undefined): { readonly use: KnobUse; readonly label: string } | undefined {
  const use = notes?.knobs.at(-1);
  return use === undefined ? undefined : { use, label: `Undo ${KNOB_UNDO_WORDS[use.knob]}` };
}

/** One option's notes, when it has any worth showing. */
export function optionNotes(notes: Pick<QuestionNotes, 'options'> | undefined, option: string): OptionNotes | undefined {
  const found = notes?.options.find((one) => one.option === option);
  if (found === undefined) return undefined;
  const any = found.pros.length + found.cons.length + found.repercussions.length + found.attachments.length > 0 || found.compare !== undefined;
  return any ? found : undefined;
}

/** Whether a question's notes have anything to show besides its options' (why, repercussions, pictures, comparisons, a recommendation). */
export function hasQuestionNotes(notes: QuestionNotes | undefined): boolean {
  if (notes === undefined) return false;
  return (notes.why ?? '') !== '' || notes.repercussions.length > 0 || notes.attachments.length > 0 || notes.compares.length > 0 || notes.recommendation !== undefined;
}

/** The labels of the options a recommendation names, in option order. */
export function recommendedLabels(question: Pick<PlanQuestion, 'options'>, notes: Pick<QuestionNotes, 'recommendation'> | undefined): string[] {
  const ids = notes?.recommendation?.options ?? [];
  return question.options.filter((option) => ids.includes(option.id)).map((option) => option.label);
}

/** The words of a parked question's badge. */
export function parkedWords(kind: PlanQuestion['parked']): string | undefined {
  return kind === 'not_now' ? 'Not now' : kind === 'dont_know' ? 'Not known yet' : undefined;
}

/** Where a file opens on the Files page of its system: the instance, the path and the first line. */
export interface FilesPlace {
  readonly system: string;
  readonly query: { readonly on?: string; readonly find: string; readonly line?: string };
}

/** How an attachment opens: a picture to show large, a file on the Files page or in the resources browser, or a web page. */
export type AttachmentView =
  | { readonly kind: 'image'; readonly src: string; readonly title: string; readonly caption?: string | undefined }
  | { readonly kind: 'files'; readonly place: FilesPlace; readonly title: string; readonly caption?: string | undefined; readonly lines?: string | undefined }
  | { readonly kind: 'resource'; readonly uri: ResourceUri; readonly title: string; readonly caption?: string | undefined }
  | { readonly kind: 'link'; readonly href: string; readonly host: string; readonly title: string; readonly caption?: string | undefined };

/** The Files page place of a file source (`system` on `instance`, at `path`, from its first line). */
export function filesPlace(source: Extract<Provenance, { type: 'file' }>): FilesPlace {
  return { system: source.system, query: { ...(source.instance === undefined ? {} : { on: source.instance }), find: source.path, ...(source.lines === undefined ? {} : { line: String(source.lines[0]) }) } };
}

/** An `fs://<instance>/<path>` uri as its Files page place, else undefined. */
export function filesPlaceOfUri(uri: string): FilesPlace | undefined {
  const match = /^fs:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (match === null) return undefined;
  const [, instance, path] = match;
  return instance === undefined || path === undefined ? undefined : { system: 'fs', query: { on: instance, find: path } };
}

/** How one attachment shows and opens. */
export function attachmentView(attachment: NoteAttachment): AttachmentView {
  const caption = attachment.caption;
  if (attachment.kind === 'image') return { kind: 'image', src: attachment.uri, title: attachment.title, caption };
  if (attachment.kind === 'file') {
    if (attachment.source?.type === 'file') {
      const lines = attachment.source.lines === undefined ? undefined : `lines ${String(attachment.source.lines[0])}–${String(attachment.source.lines[1])}`;
      return { kind: 'files', place: filesPlace(attachment.source), title: attachment.title, caption, lines };
    }
    const place = filesPlaceOfUri(attachment.uri);
    if (place !== undefined) return { kind: 'files', place, title: attachment.title, caption };
    const uri = RESOURCE_LINK.test(attachment.uri) ? ResourceUri.safeParse(attachment.uri) : undefined;
    if (uri?.success === true) return { kind: 'resource', uri: uri.data, title: attachment.title, caption };
  }
  let host = attachment.uri;
  try { host = new URL(attachment.uri).host; } catch { /* the uri as it is */ }
  return { kind: 'link', href: attachment.uri, host, title: attachment.title, caption };
}

/**
 * A staged item beside the item it matched, field by field (the proposal diff's rows: what context has now, and what
 * the plan found): title, question and text, each only when they differ.
 */
export function stagedBeside(item: Pick<PlanStaged, 'name' | 'title'>, staged: Pick<PlanNotesStaged, 'question' | 'text'> | undefined, match: PlanNotesMatch): FieldRow[] {
  const rows: FieldRow[] = [];
  const add = (field: 'title' | 'question' | 'text', before: string, after: string): void => {
    if (before.trim() !== after.trim()) rows.push({ name: item.name, field, before, after, allowed: false });
  };
  add('title', match.title, item.title);
  add('question', match.question ?? '', staged?.question ?? '');
  add('text', match.text, staged?.text ?? '');
  return rows;
}

/** A side-by-side row's field in words. */
export function fieldWords(row: Pick<FieldRow, 'field'>): string {
  return FIELD_WORDS[row.field];
}
