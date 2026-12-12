/**
 * "Get a model"'s logic (`ModelPicker.vue`), apart from its drawing so tests read it plainly: aeye's catalog as one
 * row per size, searched, filtered by ability and by what fits this machine, sorted; whether a size is installed
 * (by its digest, whatever it was pulled as, or by its name); whether it fits the machine's memory; and what a name
 * typed by hand is: installed, in the catalog, a slip with a fix (`embeddinggemma-300m` → `embeddinggemma`), or
 * neither.
 */
import {
  checkName, OLLAMA_CATALOG, taggedModel, type InstalledModel, type OllamaAbility, type OllamaCatalogModel, type OllamaCatalogTag,
} from '../shared/index.ts';
import { bytes } from './logic.ts';

/** One size of one model, as the picker lists it. */
export interface CatalogRow {
  /** The name to pull (`qwen3:8b`). */
  readonly key: string;
  readonly model: OllamaCatalogModel;
  readonly tag: OllamaCatalogTag;
  /** Whether it is the size the catalog suggests for its model. */
  readonly suggested: boolean;
}

/** Every size of every model, in the catalog's order. */
export function catalogRows(catalog: readonly OllamaCatalogModel[] = OLLAMA_CATALOG): CatalogRow[] {
  return catalog.flatMap((model) => model.tags.map((tag): CatalogRow => ({ key: tag.name, model, tag, suggested: tag.tag === model.recommended })));
}

/** How the picker orders its rows. */
export type CatalogSort = 'suggested' | 'size' | 'memory';

/** What the picker shows. */
export interface CatalogFilter {
  /** Words every row shown has (in its name, kind, family or description); case does not matter. */
  readonly query: string;
  /** Only rows that can do this; '' for any. */
  readonly ability: OllamaAbility | '';
  readonly sort: CatalogSort;
  /** Every size, or only each model's suggested one (unless the words name a size). */
  readonly allSizes: boolean;
  /** Only sizes that fit this machine (when its memory is known). */
  readonly fitsOnly: boolean;
}

/** The filter a picker starts with. */
export const DEFAULT_FILTER: CatalogFilter = { query: '', ability: '', sort: 'suggested', allSizes: false, fitsOnly: false };

/** What a model is for, in words. */
export const KIND_LABELS: Readonly<Record<OllamaCatalogModel['kind'], string>> = { chat: 'Chat', coder: 'Code', vision: 'Pictures', embedding: 'Search' };

/** The abilities in words, for the filter and each row. */
export const ABILITY_LABELS: Readonly<Record<OllamaAbility, string>> = { chat: 'Chat', embedding: 'Search', vision: 'Reads pictures', tools: 'Uses tools', reasoning: 'Thinks first' };

/** How well a size fits the machine's memory. */
export type Fit = 'fits' | 'tight' | 'too-big';

/**
 * Whether `need` bytes fit in a machine's `memory`: comfortably (three quarters of it at most, leaving room for the
 * system and other programs), tightly (all of it at most: it may run slowly or fail to load), or not at all.
 */
export function fitOf(need: number, memory: number | undefined): Fit | undefined {
  if (memory === undefined || memory <= 0) { return undefined; }
  return need <= memory * 0.75 ? 'fits' : need <= memory ? 'tight' : 'too-big';
}

/** A fit in words. */
export function fitLabel(fit: Fit): string {
  return fit === 'fits' ? 'Fits this machine' : fit === 'tight' ? 'Tight fit' : 'Too big for this machine';
}

/** The rows shown for a filter, in its order. */
export function filterRows(rows: readonly CatalogRow[], filter: CatalogFilter, memory: number | undefined): CatalogRow[] {
  const words = filter.query.toLowerCase().split(/\s+/u).filter((word) => word !== '');
  // a word that is one of a model's sizes (`8b`) shows that size even among the suggested ones
  const namesSize = (row: CatalogRow): boolean => words.some((word) => word === row.tag.tag || word === row.key);
  const shown = rows.filter((row) => {
    const text = [row.key, row.model.name, row.model.family, row.model.description, KIND_LABELS[row.model.kind], ...row.tag.abilities.map((a) => ABILITY_LABELS[a])].join(' ').toLowerCase();
    if (!words.every((word) => text.includes(word))) { return false; }
    if (filter.ability !== '' && !row.tag.abilities.includes(filter.ability)) { return false; }
    if (filter.fitsOnly && memory !== undefined && fitOf(row.tag.memory, memory) === 'too-big') { return false; }
    return filter.allSizes || row.suggested || namesSize(row);
  });
  if (filter.sort === 'size') { return shown.sort((a, b) => a.tag.size - b.tag.size); }
  if (filter.sort === 'memory') { return shown.sort((a, b) => a.tag.memory - b.tag.memory); }
  return shown;
}

/**
 * The installed model a row is, if any: the same digest (`qwen3:latest` is `qwen3:8b`), or the same name with its tag
 * (`embeddinggemma` is `embeddinggemma:latest`, which is the size `latest` points at).
 */
export function installedAs(row: CatalogRow, installed: readonly InstalledModel[]): InstalledModel | undefined {
  const latest = row.model.latest === row.tag.tag ? `${row.model.name}:latest` : undefined;
  return installed.find((model) => (model.digest !== undefined && model.digest.replace(/^sha256:/u, '').startsWith(row.tag.digest))
    || taggedModel(model.name) === row.key || taggedModel(model.name) === latest);
}

/** A size's facts in one line: `5.2 GB download · needs about 6.8 GB · 40k context`. */
export function rowLine(row: CatalogRow): string {
  const context = row.tag.contextLength >= 1024 ? `${String(Math.round(row.tag.contextLength / 1024))}k context` : `${String(row.tag.contextLength)} context`;
  return [`${bytes(row.tag.size)} download`, `needs about ${bytes(row.tag.memory)}`, context].join(' · ');
}

/** What a typed name is, for the hint under the field. */
export interface NameHint {
  /** `ok`: installed or in the catalog; `fix`: a slip with a fix; `warn`: not installed and not in the catalog; `none`: nothing typed. */
  readonly tone: 'ok' | 'fix' | 'warn' | 'none';
  readonly text: string;
  /** The name it most likely means (for `fix`). */
  readonly fix?: string;
}

/**
 * What a model name typed by hand is: installed on this Ollama (when its models are known), in the catalog, a slip
 * with an obvious fix, or neither (a name Ollama may still have: it is a warning, not an error).
 */
export function nameHint(typed: string, installed: readonly InstalledModel[] | undefined): NameHint {
  const name = typed.trim();
  if (name === '') { return { tone: 'none', text: '' }; }
  if (installed?.some((model) => taggedModel(model.name) === taggedModel(name)) === true) { return { tone: 'ok', text: 'Installed on this Ollama.' }; }
  const check = checkName(name);
  if (check.status === 'fixed' && check.suggestion !== undefined) {
    return { tone: 'fix', text: `Did you mean ${check.suggestion}?`, fix: check.suggestion };
  }
  if (check.status === 'known') {
    const size = check.match?.tag;
    const about = size === undefined ? '' : ` (${bytes(size.size)})`;
    return installed === undefined ? { tone: 'ok', text: `In the catalog: ${check.match?.model.description ?? ''}` }
      : { tone: 'warn', text: `Not pulled on this Ollama yet${about}: get it on the Ollama page.` };
  }
  return { tone: 'warn', text: installed === undefined ? 'Not a model the catalog knows: check the name (such as qwen3:8b).' : 'Not installed on this Ollama and not in the catalog: check the name.' };
}

/** The names the offered-model field suggests: the installed models first, then every size in the catalog. */
export function offerChoices(installed: readonly InstalledModel[] | undefined, catalog: readonly OllamaCatalogModel[] = OLLAMA_CATALOG): { readonly value: string; readonly label: string }[] {
  const out = new Map<string, string>();
  for (const model of installed ?? []) { out.set(model.name, `Installed · ${bytes(model.size)}`); }
  for (const row of catalogRows(catalog)) {
    if (installed !== undefined && installedAs(row, installed) !== undefined) { continue; }
    if (!out.has(row.key)) { out.set(row.key, `${KIND_LABELS[row.model.kind]} · ${bytes(row.tag.size)} · not pulled`); }
  }
  return [...out].map(([value, label]) => ({ value, label }));
}
