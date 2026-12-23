/**
 * "null removes it", through the real fns: args as the hub sends them over the link (JSON with an explicit null), so
 * the null passes the SDK's own arg parsing. A null at any other optional arg reads as left out.
 */
import { Json, QualifiedName } from '@fnloom/core';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { artifacts } from '../shared/index.ts';
import { artifactsEnv } from './env.ts';
import { createArtifactsImpl } from './impl.ts';
import { RunUploads } from './outputs.ts';

const DECK = '---\ntitle: Launch\naccent: "#1d4ed8"\nbackground: "#ffffff"\ntext: "#0f172a"\nfont: serif\nheadingFont: mono\nscale: large\nfooter: Acme\nlogo: hub://resources/logo.png\n---\n\n# Launch\n\n---\n<!-- slide: goals -->\n\n# Goals\n\n- One\n';
const Stored = z.object({ source: z.string() });

let kit: TestSystem<'artifacts', (typeof artifacts)['defs']>;
beforeEach(async () => {
  const uploads = new RunUploads('.harness-test/artifacts-null');
  kit = await testHub(artifacts, createArtifactsImpl({ settings: artifactsEnv.parse(), mermaid: { check: () => Promise.resolve({ ok: true, type: 'flowchart-v2' }) }, uploads }), { serve: { files: uploads.factory } });
});
afterEach(async () => { await kit.stop(); });

/** Run a fn with args exactly as the hub's link carries them. */
async function wire(fn: string, args: Record<string, unknown>): Promise<void> {
  const outcome = await kit.hub.run(QualifiedName.parse(`artifacts/${fn}`), Json.parse(args));
  expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'done' });
}
const source = (): string => Stored.parse(kit.records('Artifact')[0]?.value).source;

describe('null removes it', () => {
  it("takes away a cell's note and link and a sheet tab's colour, and leaves what isn't given", async () => {
    const id = (await kit.call('create', { kind: 'sheet', title: 'Costs', source: '' })).result.artifact.id;
    await wire('sheet_set', { id, range: 'A1', values: [['Rent', 1200]] });
    await wire('sheet_annotate', { id, cell: 'B1', note: 'From the lease.', link: 'https://example.com/lease' });
    await wire('sheet_layout', { id, tab: '#0f766e' });
    await wire('sheet_annotate', { id, cell: 'B1', note: null, sheet: null, expect: null });
    expect(source()).not.toContain('From the lease.');
    expect(source()).toContain('https://example.com/lease');
    // typed callers (another system, a test) send the null too
    await kit.call('sheet_annotate', { id, cell: 'B1', link: null });
    expect(source()).not.toContain('https://example.com/lease');
    await wire('sheet_layout', { id, gridlines: false, merge: null, freeze: null });
    expect(source()).toContain('#0f766e');
    await wire('sheet_layout', { id, tab: null });
    expect(source()).not.toContain('#0f766e');
  });

  it("takes away a deck's look, footer and logo, and leaves what isn't given", async () => {
    const id = (await kit.call('create', { kind: 'deck', title: 'Launch', source: DECK })).result.artifact.id;
    await wire('deck_brand', { id, footer: null, numbers: true });
    expect(source()).not.toMatch(/^footer:/m);
    expect(source()).toMatch(/^logo:/m);
    await wire('deck_brand', { id, logo: null });
    expect(source()).not.toMatch(/^logo:/m);
    await wire('deck_style', { id, accent: null, theme: null });
    expect(source()).not.toMatch(/^accent:/m);
    for (const key of ['background', 'text', 'font', 'headingFont', 'scale', 'title']) { expect(source()).toMatch(new RegExp(`^${key}:`, 'm')); }
    await wire('deck_style', { id, background: null, text: null, font: null, headingFont: null, scale: null });
    for (const key of ['background', 'text', 'font', 'headingFont', 'scale']) { expect(source()).not.toMatch(new RegExp(`^${key}:`, 'm')); }
    expect(source()).toMatch(/^title:/m);
  });

  it("takes away a slide's own look, and an inserted slide with nulls has none", async () => {
    const id = (await kit.call('create', { kind: 'deck', title: 'Launch', source: DECK })).result.artifact.id;
    await wire('deck_replace_slide', { id, slide: 'goals', background: '#0f172a', color: '#ffffff', align: 'center' });
    expect((await kit.call('deck_read_slide', { id, slide: 'goals' })).result).toMatchObject({ background: '#0f172a', color: '#ffffff', align: 'center' });
    await wire('deck_replace_slide', { id, slide: 'goals', align: null, markdown: null });
    const kept = (await kit.call('deck_read_slide', { id, slide: 'goals' })).result;
    expect(kept).toMatchObject({ background: '#0f172a', color: '#ffffff' });
    expect(kept.align).toBeUndefined();
    expect(kept.markdown).toContain('One');
    await wire('deck_replace_slide', { id, slide: 'goals', background: null, color: null, dim: null });
    const bare = (await kit.call('deck_read_slide', { id, slide: 'goals' })).result;
    expect([bare.background, bare.color, bare.dim]).toEqual([undefined, undefined, undefined]);
    await wire('deck_insert_slide', { id, after: 'end', slide: 'next', markdown: '# Next', background: null, dim: null, color: null, align: null });
    expect((await kit.call('deck_read_slide', { id, slide: 'next' })).result.background).toBeUndefined();
  });
});
