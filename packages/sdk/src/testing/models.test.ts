/**
 * The model links a system's tests use (`testing/models.ts`): a recording replays chat only, handing other modalities
 * to its live model (refusing them without one), `liveTurn` gives a real model a turn's time, and `realModel` says
 * whether real-model tests run here.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LlmForward, mintId, type ImageForwardEvent, type LlmForwardChunk } from '@fnloom/core';
import { FakeModelLink, replyChunks } from '../server/fake-models.ts';
import { liveTurn, mockModel, ModelRecording, realModel } from './models.ts';

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) { await rm(dir, { recursive: true, force: true }); }
  dir = undefined;
});

async function recordingPath(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'sdk-models-'));
  return join(dir, 'nested', 'recording.json');
}

const FORWARD = LlmForward.parse({ request: { messages: [{ role: 'user', content: 'hi' }] }, stream: true });

async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) { out.push(item); }
  return out;
}

describe('a recording with no live model', () => {
  it('replays chat only, refusing every other modality', async () => {
    const link = mockModel({ recording: await recordingPath(), live: undefined, models: [] });
    await expect(link.model({ modality: 'embed', texts: ['a'] })).rejects.toThrow('A recording replays chat only, not embed.');
    await expect(drain(link.image({ modality: 'image', prompt: 'a fox' }))).rejects.toThrow('A recording replays chat only, not image.');
    await expect(link.estimate({ modality: 'image', prompt: 'a fox' })).rejects.toThrow('not image estimates');
    expect(link.connected()).toBe(true);
    expect(await link.models()).toEqual([]);
  });

  it('says how to record a reply it does not have', async () => {
    const recording = await recordingPath();
    const link = mockModel({ recording, live: undefined });
    await expect(drain(link.llm(FORWARD))).rejects.toThrow(/has 0 replies and no real model to record reply 1 from/);
  });
});

describe('a recording with a live model', () => {
  it('records chat replies to the file and hands other calls to the live model', async () => {
    const recording = await recordingPath();
    const live = new FakeModelLink({ reply: () => replyChunks('recorded') });
    const link = mockModel({ recording, live });
    const chunks: LlmForwardChunk[] = await drain(link.llm(FORWARD));
    expect(chunks.some((c) => c.type === 'chunk' && c.chunk.content === 'recorded')).toBe(true);
    const saved = ModelRecording.parse(JSON.parse(await readFile(recording, 'utf8')));
    expect(saved.replies).toHaveLength(1);

    // replayed from the file by a link with no live model
    const replay = mockModel({ recording, live: undefined });
    expect(await drain(replay.llm(FORWARD))).toEqual(saved.replies[0]);

    const embedded = await link.model({ modality: 'embed', texts: ['abc'] });
    expect(embedded.modality).toBe('embed');
    const events: ImageForwardEvent[] = await drain(link.image({ modality: 'image', prompt: 'a fox', run: mintId('run') }));
    expect(events.at(-1)?.type).toBe('done');
    expect(typeof (await link.estimate({ modality: 'image', prompt: 'a fox' })).cost).toBe('number');
  });
});

describe('liveTurn', () => {
  it('gives a turn\'s time, four minutes by default', () => {
    const before = Date.now();
    const turn = liveTurn();
    expect(turn.budget).toEqual({ cost: 1, time: 240_000, limitedBy: 'turn' });
    expect(turn.deadline).toBeGreaterThanOrEqual(before + 240_000);
    const short = liveTurn(5_000);
    expect(short.budget.time).toBe(5_000);
    expect(short.deadline - Date.now()).toBeLessThanOrEqual(5_000);
  });
});

describe('realModel', () => {
  it('is available exactly when it has a link', () => {
    expect(realModel.available()).toBe(realModel.link() !== undefined);
  });

  // declared as a real-model test: skipped without a key; with one, it only checks the link it is handed
  realModel.it('hands a real-model test its link', (model) => {
    expect(model).toBeDefined();
  }, 5_000);
});
