/**
 * "Get a model": the catalog as rows, searched, filtered and sorted; installed sizes found by digest or name; fits
 * against the machine's memory; and names typed by hand (installed, in the catalog, a slip, or unknown).
 */
import { describe, expect, it } from 'vitest';
import { OLLAMA_CATALOG, type InstalledModel } from '../shared/index.ts';
import { catalogRows, DEFAULT_FILTER, filterRows, fitOf, installedAs, nameHint, offerChoices, rowLine } from './catalog.ts';

const rows = catalogRows();
const row = (key: string) => { const found = rows.find((r) => r.key === key); if (found === undefined) { throw new Error(`no ${key}`); } return found; };
const installed = (name: string, extra: Partial<InstalledModel> = {}): InstalledModel => ({ name, size: 1, capabilities: ['chat'], servedWindow: 4_096, offered: false, ...extra });

describe('the catalog rows', () => {
  it('has a row per size, one suggested per model', () => {
    expect(rows.length).toBe(OLLAMA_CATALOG.reduce((n, m) => n + m.tags.length, 0));
    expect(rows.filter((r) => r.suggested).length).toBe(OLLAMA_CATALOG.length);
    expect(row('embeddinggemma:300m').model.prefixes?.query).toBe('task: search result | query: ');
  });

  it('shows suggested sizes by default, every size on asking, and a size the words name', () => {
    const suggested = filterRows(rows, DEFAULT_FILTER, undefined);
    expect(suggested.map((r) => r.model.name)).toEqual(OLLAMA_CATALOG.map((m) => m.name));
    expect(filterRows(rows, { ...DEFAULT_FILTER, allSizes: true }, undefined)).toHaveLength(rows.length);
    expect(filterRows(rows, { ...DEFAULT_FILTER, query: 'qwen3 14b' }, undefined).map((r) => r.key)).toContain('qwen3:14b');
  });

  it('filters by ability and words, and sorts by download or memory', () => {
    const search = filterRows(rows, { ...DEFAULT_FILTER, ability: 'embedding' }, undefined);
    expect(search.length).toBeGreaterThan(5);
    expect(search.every((r) => r.model.kind === 'embedding')).toBe(true);
    expect(filterRows(rows, { ...DEFAULT_FILTER, query: 'GEMMA search' }, undefined).map((r) => r.model.name)).toEqual(['embeddinggemma', 'embeddinggemma-2']);
    const bySize = filterRows(rows, { ...DEFAULT_FILTER, allSizes: true, sort: 'size' }, undefined).map((r) => r.tag.size);
    expect(bySize).toEqual([...bySize].sort((a, b) => a - b));
    const byMemory = filterRows(rows, { ...DEFAULT_FILTER, sort: 'memory' }, undefined).map((r) => r.tag.memory);
    expect(byMemory).toEqual([...byMemory].sort((a, b) => a - b));
  });

  it('says what fits a machine, and hides what doesn’t on asking', () => {
    expect([fitOf(6e9, 16e9), fitOf(14e9, 16e9), fitOf(20e9, 16e9), fitOf(1, undefined)]).toEqual(['fits', 'tight', 'too-big', undefined]);
    const fitting = filterRows(rows, { ...DEFAULT_FILTER, allSizes: true, fitsOnly: true }, 8e9);
    expect(fitting.every((r) => r.tag.memory <= 8e9)).toBe(true);
    expect(fitting.length).toBeLessThan(rows.length);
  });

  it('reads a size in one line', () => {
    expect(rowLine(row('qwen3:8b'))).toBe('5.2 GB download · needs about 6.8 GB · 40k context');
  });
});

describe('installed sizes', () => {
  it('finds one by its digest, whatever it was pulled as, or by its name', () => {
    const qwen = row('qwen3:8b');
    expect(installedAs(qwen, [installed('qwen3:latest', { digest: `${qwen.tag.digest}ffffffffffff` })])?.name).toBe('qwen3:latest');
    expect(installedAs(row('embeddinggemma:300m'), [installed('embeddinggemma:latest')])?.name).toBe('embeddinggemma:latest');
    expect(installedAs(row('qwen3:4b'), [installed('qwen3:latest')])).toBeUndefined();
  });

  it('offers installed models first, then the catalog’s not pulled', () => {
    const choices = offerChoices([installed('qwen3:8b', { size: 5_225_000_000 })]);
    expect(choices[0]).toEqual({ value: 'qwen3:8b', label: 'Installed · 5.2 GB' });
    expect(choices.filter((c) => c.value === 'qwen3:8b')).toHaveLength(1);
    expect(choices.some((c) => c.value === 'embeddinggemma:300m' && c.label.endsWith('not pulled'))).toBe(true);
  });
});

describe('names typed by hand', () => {
  const pulled = [installed('qwen3:8b')];
  it('says installed, in the catalog, not pulled, a slip, or unknown', () => {
    expect(nameHint('', pulled).tone).toBe('none');
    expect(nameHint('qwen3:8b', pulled)).toEqual({ tone: 'ok', text: 'Installed on this Ollama.' });
    expect(nameHint('qwen3:8b', undefined).tone).toBe('ok');
    expect(nameHint('gemma3:4b', pulled)).toEqual({ tone: 'warn', text: 'Not pulled on this Ollama yet (3.4 GB): get it on the Ollama page.' });
    expect(nameHint('embeddinggemma-300m', pulled)).toEqual({ tone: 'fix', text: 'Did you mean embeddinggemma?', fix: 'embeddinggemma' });
    expect(nameHint('my-own-model', pulled)).toEqual({ tone: 'warn', text: 'Not installed on this Ollama and not in the catalog: check the name.' });
  });
});
