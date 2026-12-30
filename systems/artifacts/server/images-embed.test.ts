/**
 * Library images in documents (`![caption](images:<id>)`): the check takes them, and exports draw each as the image's
 * current picture, read through `images/read` every time (so a document stays current with its images), or say so
 * when the images system isn't there.
 */
import { reject } from '@ayepi/core';
import { Json, ResourceRecord, mintId, type ContentRef, type RunSettled } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { artifacts } from '../shared/index.ts';
import { checkSource } from './check.ts';
import { artifactsEnv } from './env.ts';
import { createArtifactsImpl } from './impl.ts';

type Kit = TestSystem<'artifacts', (typeof artifacts)['defs']>;
let kit: Kit | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

const done = (result: Json): RunSettled => ({ status: 'done', result });
const Args = z.record(z.string(), z.unknown());
/** A 1×1 PNG. */
const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
const DOC = '# Kitchen\n\nThe new look:\n\n![The wall](images:rec_01JIMG0000000000000000000)\n';

/** The artifacts system with a hub whose images system answers `images/read` with the image's current picture (or isn't there). */
async function start(images: 'there' | 'absent'): Promise<{ kit: Kit; reads: string[]; current: { uri: string } }> {
  const mermaid = { check: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };
  const running = await testHub(artifacts, createArtifactsImpl({ settings: artifactsEnv.parse(), mermaid }));
  kit = running;
  const reads: string[] = [];
  const current = { uri: 'hub://resources/images/img_a/1-aaa.png' };
  const pictures = new Map<string, ContentRef>();
  running.hub.onResource = (read) => {
    reads.push(read.uri);
    pictures.set(read.uri, pictures.get(read.uri) ?? running.hub.put(PIXEL, 'image/png'));
    if (read.uri.startsWith('hub://resources/images/')) { return Promise.resolve({ stat: { uri: read.uri, name: 'pic.png', type: 'file', mime: 'image/png', size: PIXEL.byteLength, version: 'v1' }, bytes: pictures.get(read.uri) }); }
    return Promise.reject(reject(404, 'NOT_FOUND', 'no such resource'));
  };
  running.hub.onCall = async (call) => {
    await running.hub.peer().call('child', { parent: call.parent, key: call.key, run: mintId('run') });
    const args = Args.parse(call.args);
    if (call.fn === 'images/read') {
      if (images === 'absent') { return { status: 'failed', error: { class: 'caller', message: 'images/read is not found', code: 'FN_NOT_FOUND' } }; }
      const image = { id: args['image'], title: 'Wall', about: '', tags: [], version: 1, file: { uri: current.uri, mime: 'image/png', width: 1, height: 1 }, origin: 'generated', step: { kind: 'generate' }, markups: [], updatedAt: '2026-12-03T12:00:00.000Z' };
      return done(Json.parse({ uri: current.uri, image, version: 1, versions: 1, markups: [], notes: [] }));
    }
    if (call.fn === hub.fns.resource_import.name) {
      const uri = `hub://resources/${z.string().parse(args['path'])}/${encodeURIComponent(z.string().parse(args['name']))}`;
      return done(Json.parse(ResourceRecord.parse({ uri, system: 'hub', stat: { uri, name: z.string().parse(args['name']), type: 'file', size: 1, version: 'h' }, links: [], seenAt: 1 })));
    }
    return running.hub.fns.settle(call) ?? done(null);
  };
  return { kit: running, reads, current };
}

describe('library images in documents', () => {
  it('passes the check', async () => {
    const checked = await checkSource('document', DOC, { mermaid: () => Promise.resolve({ ok: true, type: 'flowchart-v2' }) }, 6);
    expect(checked.errors).toBe(0);
    const bad = await checkSource('document', '![x](images:nope)', { mermaid: () => Promise.resolve({ ok: true, type: 'flowchart-v2' }) }, 6);
    expect(bad.errors).toBe(1);
  });

  it('draws the image\'s current picture into an export, read again each time', async () => {
    const { kit: running, reads, current } = await start('there');
    const made = await running.call('create', { kind: 'document', title: 'Kitchen', source: DOC });
    const id = made.result.artifact.id;
    const html = await running.call('export', { id, format: 'html' });
    expect(html.result.mime).toBe('text/html');
    expect(reads).toContain('hub://resources/images/img_a/1-aaa.png');
    expect(running.hub.calls.filter((call) => call.fn === 'images/read').map((call) => Args.parse(call.args)['image'])).toEqual(['rec_01JIMG0000000000000000000']);
    // the image changed: the next export reads its new picture, not a kept file
    current.uri = 'hub://resources/images/img_a/2-bbb.png';
    await running.call('export', { id, format: 'html' });
    expect(reads).toContain('hub://resources/images/img_a/2-bbb.png');
  });

  it('says the images system is missing rather than failing the export', async () => {
    const { kit: running } = await start('absent');
    const made = await running.call('create', { kind: 'document', title: 'Kitchen', source: DOC });
    const run = await running.run('export', { id: made.result.artifact.id, format: 'html' });
    expect(run.outcome.status).toBe('done');
  });
});
