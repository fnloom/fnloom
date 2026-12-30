/**
 * The Sources tab's pure parts: words for kinds, states, decisions and who decided; schedules, budgets and counts in
 * words; the add-source form read into the hub's arguments (and a source back into the form); dry-run pages added up;
 * and the ledger grouped by folder. Pure, so they are tested alone.
 */
import {
  DEFAULT_SOURCE_RULES, FILE_FAMILY_NAMES, FileType, locationValues, SOURCE_LLM_BATCH, scheduleMinutes, type ContextSourceAddArgs, type ContextSourceRecord, type ContextSourceUpdateArgs,
  type FileFamily, type PersonalDataCheck, type SourceCounts, type SourceDecide, type SourceDecision, type SourceFileRecord, type SourceImport, type SourceKind,
  type SourceKindInfo, type SourcePreview, type SourceSchedule, type SourceState,
} from '@fnloom/core';
import type { IconName } from '../../../ui/icons.ts';
import type { Tone } from '../../../ui/types.ts';
import { formatBytes, formatCost } from '../../../chat/logic/format.ts';

export { formatBytes, formatCost };

/** Each kind's icon. */
export const KIND_ICONS: Record<SourceKind, IconName> = {
  zip: 'archive', files: 'file', 'local-folder': 'folder', 'google-drive': 'globe', sharepoint: 'globe', github: 'code', gitlab: 'code', dropbox: 'download', fs: 'folder', zendesk: 'inbox',
};

/** Each kind in words, for when the hub's list of kinds hasn't come yet. */
export const KIND_WORDS: Record<SourceKind, string> = {
  zip: 'Zip file', files: 'Files', 'local-folder': 'Folder on this computer', 'google-drive': 'Google Drive', sharepoint: 'SharePoint', github: 'GitHub', gitlab: 'GitLab', dropbox: 'Dropbox', fs: 'Folders on a machine', zendesk: 'Zendesk',
};

/** What a source is doing, in words and colour. */
export const STATE_WORDS: Record<SourceState, { readonly label: string; readonly tone: Tone; readonly live: boolean }> = {
  idle: { label: 'Up to date', tone: 'ok', live: false },
  listing: { label: 'Listing files', tone: 'accent', live: true },
  deciding: { label: 'Deciding', tone: 'accent', live: true },
  importing: { label: 'Importing', tone: 'accent', live: true },
  paused: { label: 'Paused', tone: 'warn', live: false },
  error: { label: 'Needs attention', tone: 'danger', live: false },
};

/** A decision in words and colour. */
export const DECISION_WORDS: Record<SourceDecision, { readonly label: string; readonly tone: Tone }> = {
  pending: { label: 'Undecided', tone: 'neutral' },
  included: { label: 'Included', tone: 'ok' },
  excluded: { label: 'Excluded', tone: 'danger' },
  'ruled-out': { label: 'Ruled out', tone: 'neutral' },
};

/** An import's state in words. */
export const IMPORT_WORDS: Record<SourceImport, string> = {
  wanted: 'Waiting for upload', uploaded: 'Uploaded', importing: 'Importing', imported: 'Imported', held: 'Held: personal data', failed: 'Import failed',
};

/** A file family in words. */
export const FAMILY_WORDS: Record<FileFamily, string> = {
  documents: 'Documents', text: 'Text', data: 'Data and spreadsheets', code: 'Code', images: 'Pictures', audio: 'Audio', video: 'Video',
};

/** How a source decides, in words. */
export const DECIDE_WORDS: Record<SourceDecide['by'], string> = {
  none: 'Import every file the rules let through',
  model: 'Source file picker (a decision model)',
  llm: 'A chat model (LLM), with reasons',
};

/** The personal-data check in words. */
export const PERSONAL_WORDS: Record<PersonalDataCheck, string> = {
  hold: 'Hold files that look personal until someone lets them in',
  flag: 'Import them and mark them',
  off: 'Don’t check',
};

/** Who decided, in words: you, a person, the Source file picker, an LLM, or the rules. */
export function decidedByText(by: string | undefined, me?: string, nameOf: (id: string) => string = (id) => id): string {
  if (by === undefined) { return ''; }
  if (by === 'rules') { return 'File rules'; }
  if (by.startsWith('user:')) { const id = by.slice('user:'.length); return id === me ? 'You' : nameOf(id); }
  if (by.startsWith('model:')) { return 'Source file picker'; }
  if (by.startsWith('llm:')) { return `LLM (${by.slice('llm:'.length)})`; }
  return by;
}

/** A schedule in words. */
export function scheduleText(schedule: SourceSchedule): string {
  if (schedule.mode === 'manual') { return 'By hand'; }
  if (schedule.mode === 'live') { return `Live (checked every ${String(schedule.fallbackMinutes)} minutes too)`; }
  if (schedule.every === 'custom') { return `Every ${minutesText(scheduleMinutes(schedule) ?? 0)}`; }
  return { hourly: 'Every hour', daily: 'Every day', weekly: 'Every week' }[schedule.every];
}

/** Minutes in words: "45 minutes", "3 hours", "2 days". */
export function minutesText(minutes: number): string {
  if (minutes % (60 * 24) === 0) { const days = minutes / (60 * 24); return `${String(days)} ${days === 1 ? 'day' : 'days'}`; }
  if (minutes % 60 === 0) { const hours = minutes / 60; return `${String(hours)} ${hours === 1 ? 'hour' : 'hours'}`; }
  return `${String(minutes)} minutes`;
}

/** What a source spent against its budget: "$0.42 of $5.00 this month", or what it spent when it has none. */
export function budgetText(source: Pick<ContextSourceRecord, 'budget'>, spent: number): string {
  const budget = source.budget;
  if (budget === undefined) { return `${formatCost(spent)} spent, no budget`; }
  const period = { day: 'today (UTC)', week: 'this week (UTC, from Monday)', month: 'this month (UTC)', total: 'in all' }[budget.period];
  return `${formatCost(spent)} of ${formatCost(budget.maxCost)} ${period}`;
}

/** The share of the budget used (0 to 1), or undefined without one. */
export function budgetShare(source: Pick<ContextSourceRecord, 'budget'>, spent: number): number | undefined {
  const budget = source.budget;
  if (budget === undefined) { return undefined; }
  return budget.maxCost <= 0 ? 1 : Math.min(1, spent / budget.maxCost);
}

/** The counts people read most, in order, with their words (only the non-zero ones, but always "listed"). */
export function countRows(counts: SourceCounts): { readonly key: keyof SourceCounts; readonly label: string; readonly value: number }[] {
  const words: ReadonlyArray<readonly [keyof SourceCounts, string]> = [
    ['listed', 'Listed'], ['ruledOut', 'Ruled out'], ['decided', 'Decided'], ['included', 'Included'], ['excluded', 'Excluded'], ['uploaded', 'Uploaded'],
    ['imported', 'Imported'], ['removed', 'Removed'], ['held', 'Held'], ['failed', 'Failed'], ['renamed', 'Renamed'], ['gone', 'Gone at the source'],
  ];
  return words.filter(([key]) => key === 'listed' || counts[key] > 0).map(([key, label]) => ({ key, label, value: counts[key] }));
}

/** A count with its noun: "1 file", "12 files". */
export function filesText(count: number, noun = 'file'): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
}

// ─── The add-source form ───

/** The form as typed: strings for numbers, lists for the rules. */
export interface SourceDraft {
  kind: SourceKind;
  name: string;
  /** The group's id ('' before one is chosen). */
  group: string;
  types: FileType[];
  dirsInclude: string[];
  dirsExclude: string[];
  include: string[];
  exclude: string[];
  /** The largest file, in MB. */
  maxMb: string;
  hidden: boolean;
  decideBy: SourceDecide['by'];
  logic: string;
  llmBatch: string;
  llmModel: string;
  /** A threshold for the Source file picker ('' for the role's). */
  threshold: string;
  scheduleMode: SourceSchedule['mode'];
  every: 'hourly' | 'daily' | 'weekly' | 'custom';
  minutes: string;
  /** A budget in dollars ('' for none). */
  budget: string;
  period: 'day' | 'week' | 'month' | 'total';
  personalData: PersonalDataCheck;
  /** Where its files are, by the kind's location fields (a repository, a branch, a folder). */
  location: Record<string, string>;
  /** The sign-in it uses (a connection id; '' for none). */
  connection: string;
}

/** A new source's form: documents and text, nobody deciding, by hand, holding personal data. */
export function blankDraft(kind: SourceKind = 'zip', group = ''): SourceDraft {
  const rules = DEFAULT_SOURCE_RULES;
  return {
    kind, name: '', group, types: [...rules.types], dirsInclude: [], dirsExclude: [], include: [], exclude: [], maxMb: String(Math.round(rules.maxBytes / 1024 / 1024)), hidden: false,
    decideBy: 'none', logic: '', llmBatch: String(SOURCE_LLM_BATCH), llmModel: '', threshold: '', scheduleMode: 'manual', every: 'daily', minutes: '360', budget: '', period: 'month',
    personalData: 'hold', location: {}, connection: '',
  };
}

/** A source read back into the form, to change it. */
export function draftOf(source: ContextSourceRecord): SourceDraft {
  const schedule = source.schedule;
  return {
    kind: source.kind, name: source.name, group: source.group, types: [...source.rules.types], dirsInclude: [...source.rules.dirsInclude], dirsExclude: [...source.rules.dirsExclude],
    include: [...source.rules.include], exclude: [...source.rules.exclude], maxMb: String(Math.round(source.rules.maxBytes / 1024 / 1024)), hidden: source.rules.hidden,
    decideBy: source.decide.by, logic: source.decide.logic, llmBatch: String(source.decide.llmBatch), llmModel: source.decide.llmModel ?? '',
    threshold: source.decide.threshold === undefined ? '' : String(source.decide.threshold), scheduleMode: schedule.mode,
    every: schedule.mode === 'periodic' ? schedule.every : 'daily', minutes: schedule.mode === 'periodic' && schedule.minutes !== undefined ? String(schedule.minutes) : schedule.mode === 'live' ? String(schedule.fallbackMinutes) : '360',
    budget: source.budget === undefined ? '' : String(source.budget.maxCost), period: source.budget?.period ?? 'month', personalData: source.personalData,
    location: { ...source.location }, connection: source.connection ?? '',
  };
}

/** A checked form: what it reads as, or why it can't be sent. */
export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

/** The kinds' schedule modes a form may pick (manual always). */
export function scheduleModes(kinds: ReadonlyArray<{ readonly kind: SourceKind; readonly schedules: readonly string[] }>, kind: SourceKind): ReadonlySet<SourceSchedule['mode']> {
  const found = kinds.find((one) => one.kind === kind);
  const modes = new Set<SourceSchedule['mode']>(['manual']);
  for (const mode of found?.schedules ?? []) { if (mode === 'periodic' || mode === 'live') { modes.add(mode); } }
  return modes;
}

/** The parts of the form every source shares, read and checked. */
function readShared(draft: SourceDraft): Checked<Pick<ContextSourceAddArgs, 'schedule' | 'rules' | 'decide' | 'budget' | 'personalData'>> {
  const maxMb = Number(draft.maxMb);
  if (!Number.isFinite(maxMb) || maxMb <= 0 || maxMb > 200) { return { ok: false, problem: 'The largest file must be between 1 and 200 MB.' }; }
  if (draft.types.length === 0) { return { ok: false, problem: 'Choose at least one kind of file.' }; }
  const llmBatch = Number(draft.llmBatch);
  if (draft.decideBy === 'llm' && (!Number.isInteger(llmBatch) || llmBatch < 1 || llmBatch > 1000)) { return { ok: false, problem: 'File names per LLM call must be a whole number from 1 to 1000.' }; }
  if (draft.decideBy !== 'none' && draft.logic.trim() === '') { return { ok: false, problem: 'Write the decision instructions: which files should be kept as context.' }; }
  const threshold = draft.threshold.trim() === '' ? undefined : Number(draft.threshold);
  if (threshold !== undefined && (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)) { return { ok: false, problem: 'The threshold is a number from 0 to 1.' }; }
  let schedule: SourceSchedule = { mode: 'manual' };
  if (draft.scheduleMode === 'periodic') {
    const minutes = Number(draft.minutes);
    if (draft.every === 'custom' && (!Number.isInteger(minutes) || minutes < 5)) { return { ok: false, problem: 'A custom schedule is at least every 5 minutes.' }; }
    schedule = { mode: 'periodic', every: draft.every, ...(draft.every === 'custom' ? { minutes } : {}) };
  } else if (draft.scheduleMode === 'live') {
    schedule = { mode: 'live', fallbackMinutes: 15 };
  }
  let budget: ContextSourceAddArgs['budget'];
  if (draft.budget.trim() !== '') {
    const maxCost = Number(draft.budget);
    if (!Number.isFinite(maxCost) || maxCost < 0) { return { ok: false, problem: 'The budget is an amount in dollars, like 5 or 0.50.' }; }
    budget = { maxCost, period: draft.period };
  }
  const decide: SourceDecide = {
    by: draft.decideBy, logic: draft.logic.trim(), llmBatch: draft.decideBy === 'llm' ? llmBatch : SOURCE_LLM_BATCH,
    ...(draft.decideBy === 'llm' && draft.llmModel.trim() !== '' ? { llmModel: draft.llmModel.trim() } : {}),
    ...(draft.decideBy === 'model' && threshold !== undefined ? { threshold } : {}),
  };
  return {
    ok: true,
    value: {
      schedule, decide, personalData: draft.personalData, ...(budget === undefined ? {} : { budget }),
      rules: {
        types: [...draft.types], dirsInclude: [...draft.dirsInclude], dirsExclude: [...draft.dirsExclude], include: [...draft.include], exclude: [...draft.exclude],
        maxBytes: Math.round(maxMb * 1024 * 1024), hidden: draft.hidden,
      },
    },
  };
}

/** The form read into a new source's arguments. */
export function addArgs(draft: SourceDraft): Checked<ContextSourceAddArgs> {
  if (draft.name.trim() === '') { return { ok: false, problem: 'Give the source a name.' }; }
  if (draft.group === '') { return { ok: false, problem: 'Choose the group its context goes into.' }; }
  const shared = readShared(draft);
  if (!shared.ok) { return shared; }
  const location = readLocation(draft.location);
  return {
    ok: true,
    value: {
      name: draft.name.trim(), group: draft.group, kind: draft.kind, ...shared.value, ...(Object.keys(location).length === 0 ? {} : { location }),
      ...(draft.connection === '' ? {} : { connection: draft.connection }),
    },
  };
}

/** The form read into a change of a source (a removed budget sent as `null`). */
export function updateArgs(source: ContextSourceRecord, draft: SourceDraft): Checked<ContextSourceUpdateArgs> {
  if (draft.name.trim() === '') { return { ok: false, problem: 'Give the source a name.' }; }
  const shared = readShared(draft);
  if (!shared.ok) { return shared; }
  const { budget, ...rest } = shared.value;
  const location = readLocation(draft.location);
  const moved = !sameLocation(location, readLocation(source.location));
  const connection = draft.connection === '' ? undefined : draft.connection;
  const reconnected = connection !== source.connection;
  return {
    ok: true,
    value: {
      id: source.id, name: draft.name.trim(), ...rest, budget: budget ?? null, ...(moved ? { location } : {}), ...(reconnected ? { connection: connection ?? null } : {}),
    },
  };
}

/** A location as typed, trimmed, its empty fields left out. */
export function readLocation(location: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(location).flatMap(([key, value]) => (value.trim() === '' ? [] : [[key, value.trim()]])));
}

function sameLocation(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
}

/**
 * A draft with a kind's starting file rules (`SourceKindInfo.startRules`: fs leaves out `node_modules` and logs), for a
 * new source when its kind is chosen. Types that aren't families or extensions are left out.
 */
export function withStartRules(draft: SourceDraft, info: Pick<SourceKindInfo, 'startRules'> | undefined): SourceDraft {
  const start = info?.startRules;
  if (start === undefined) { return draft; }
  const types = (start.types ?? []).flatMap((type) => { const parsed = FileType.safeParse(type); return parsed.success ? [parsed.data] : []; });
  return {
    ...draft, ...(types.length > 0 ? { types } : {}), ...(start.exclude === undefined ? {} : { exclude: [...start.exclude] }),
    ...(start.dirsExclude === undefined ? {} : { dirsExclude: [...start.dirsExclude] }),
  };
}

/** A multiple location field's values with one more (each once), as the location keeps them: one per line. */
export function withLocationValue(current: string | undefined, value: string): string {
  const values = locationValues(current);
  return (values.includes(value) ? values : [...values, value]).join('\n');
}

/** A multiple location field's values without one. */
export function withoutLocationValue(current: string | undefined, value: string): string {
  return locationValues(current).filter((one) => one !== value).join('\n');
}

// ─── Sign-in and location ───

/** Whether a kind asks for a sign-in or a location (the wizard's "Sign in and location" step). */
export function asksWhere(info: Pick<SourceKindInfo, 'connect' | 'location'> | undefined): boolean {
  return info !== undefined && (info.connect !== undefined || (info.location?.length ?? 0) > 0);
}

/** Whether the hub lists a kind's files itself with nothing picked here (a cloud service; not a zip, which is uploaded). */
export function listedByHub(info: Pick<SourceKindInfo, 'kind' | 'listing'> | undefined): boolean {
  return info !== undefined && info.listing === 'hub' && info.kind !== 'zip';
}

/** What is missing on the sign-in and location step, or ''. */
export function whereProblem(info: Pick<SourceKindInfo, 'connect' | 'location'> | undefined, draft: Pick<SourceDraft, 'location' | 'connection'>): string {
  if (info === undefined) { return ''; }
  if (info.connect !== undefined && draft.connection === '') { return 'Choose a sign-in, or sign in.'; }
  const missing = (info.location ?? []).find((field) => field.required === true && (draft.location[field.name] ?? '').trim() === '');
  return missing === undefined ? '' : `Fill in ${missing.label}.`;
}

/**
 * A location with one field changed: the fields after it that are picked from a list are cleared, as their values
 * depend on the ones before (another repository has other branches).
 */
export function withLocationField(info: Pick<SourceKindInfo, 'location'> | undefined, location: Readonly<Record<string, string>>, name: string, value: string): Record<string, string> {
  const fields = info?.location ?? [];
  const at = fields.findIndex((field) => field.name === name);
  const next: Record<string, string> = { ...location, [name]: value };
  if (location[name] === value) { return next; }
  const cleared = new Set(fields.slice(at + 1).filter((field) => field.pick === true).map((field) => field.name));
  return Object.fromEntries(Object.entries(next).filter(([key]) => !cleared.has(key)));
}

/** Whether a change touches the decision instructions (re-evaluating is then offered). */
export function logicChanged(source: ContextSourceRecord, draft: SourceDraft): boolean {
  return source.decide.by !== draft.decideBy || source.decide.logic.trim() !== draft.logic.trim();
}

/** The file families, for the rules' choices. */
export const FAMILIES: readonly FileFamily[] = FILE_FAMILY_NAMES;

/** A typed extension (`md`, `.MD`) read into a file type, or undefined. */
export function readExtension(text: string): FileType | undefined {
  const ext = `.${text.trim().replace(/^\.+/, '').toLowerCase()}`;
  return /^\.[a-z0-9]{1,12}$/.test(ext) ? ext : undefined;
}

/** A typed folder (`docs/`, `/a/b`) read into a folder path from the source's top, or undefined. */
export function readFolder(text: string): string | undefined {
  const clean = text.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return clean === '' || clean.split('/').includes('..') ? undefined : clean;
}

/** A typed name pattern, or undefined when empty. */
export function readPattern(text: string): string | undefined {
  const clean = text.trim();
  return clean === '' ? undefined : clean;
}

// ─── Dry runs ───

/** An empty preview to add pages to. */
export function emptyPreview(batch = 1): SourcePreview {
  return {
    counts: { listed: 0, ruledOut: 0, decided: 0, included: 0, excluded: 0, uploaded: 0, imported: 0, removed: 0, held: 0, failed: 0, renamed: 0, gone: 0 },
    samples: { ruledOut: [], toDecide: [], included: [], excluded: [], gone: [] }, toDecide: 0, calls: 0, batch,
  };
}

/** How many paths of each kind a preview keeps. */
export const PREVIEW_SAMPLES = 8;

/** Every count's key. */
export const COUNT_KEYS: readonly (keyof SourceCounts)[] = ['listed', 'ruledOut', 'decided', 'included', 'excluded', 'uploaded', 'imported', 'removed', 'held', 'failed', 'renamed', 'gone'];

/** Two pages of a dry run added up: counts and files to decide summed, samples kept to a few, calls and cost worked out again. */
export function addPreviews(a: SourcePreview, b: SourcePreview): SourcePreview {
  const counts = { ...a.counts };
  for (const key of COUNT_KEYS) { counts[key] = a.counts[key] + b.counts[key]; }
  const take = <T>(x: readonly T[], y: readonly T[]): T[] => [...x, ...y].slice(0, PREVIEW_SAMPLES);
  const toDecide = a.toDecide + b.toDecide;
  const batch = Math.max(1, b.batch);
  const costPerCall = b.costPerCall ?? a.costPerCall;
  const calls = Math.ceil(toDecide / batch);
  const sampled = [...(a.sampled ?? []), ...(b.sampled ?? [])];
  const problem = b.problem ?? a.problem;
  return {
    counts, toDecide, batch, calls,
    samples: {
      ruledOut: take(a.samples.ruledOut, b.samples.ruledOut), toDecide: take(a.samples.toDecide, b.samples.toDecide), included: take(a.samples.included, b.samples.included),
      excluded: take(a.samples.excluded, b.samples.excluded), gone: take(a.samples.gone, b.samples.gone),
    },
    ...(costPerCall === undefined ? {} : { costPerCall, estimate: calls * costPerCall }),
    ...(sampled.length === 0 ? {} : { sampled }),
    ...(problem === undefined ? {} : { problem }),
  };
}

/** What deciding would take, in words: "312 files to decide: about 2 calls, about $0.004". */
export function estimateText(preview: Pick<SourcePreview, 'toDecide' | 'calls' | 'estimate'>): string {
  if (preview.toDecide === 0) { return 'Nothing to decide.'; }
  const calls = `about ${filesText(preview.calls, 'call')}`;
  return `${filesText(preview.toDecide)} to decide: ${calls}${preview.estimate === undefined ? '' : `, about ${formatCost(preview.estimate)}`}.`;
}

// ─── The ledger ───

/** The ledger's rows grouped under their folder, in path order. */
export function byFolder(files: readonly SourceFileRecord[]): { readonly folder: string; readonly files: readonly SourceFileRecord[] }[] {
  const groups = new Map<string, SourceFileRecord[]>();
  for (const file of [...files].sort((x, y) => x.path.localeCompare(y.path))) {
    const slash = file.path.lastIndexOf('/');
    const folder = file.dir ? file.path : slash === -1 ? '' : file.path.slice(0, slash);
    const list = groups.get(folder) ?? [];
    if (!file.dir) { list.push(file); }
    groups.set(folder, list);
  }
  // the top folder's own files first, then each folder in path order
  return [...groups].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b))).map(([folder, list]) => ({ folder, files: list }));
}

/** A path's last part. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
