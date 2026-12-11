/**
 * `npm run bench:turn`: how long the hub takes to make a chat turn's model request, step by step. It starts a hub in
 * this process with every real module, a SQLite file in a temporary folder and a scripted model that answers at once
 * (so only the hub's own work is counted), and a scripted embedder that answers after `BENCH_EMBED_MS` (an
 * embedder busy indexing, Ollama or a provider, can take seconds). In one chat it sends a few earlier messages, then times plain
 * short messages and messages with a small text file, and prints each step's median (from `chat.turn.prep`: the
 * person's send, then the agent's first step up to the request and the model's first token).
 *
 *   npm run bench:turn                          10 of each, the embedder answering in 30 ms
 *   BENCH_TURNS=20 BENCH_EMBED_MS=4500 npm run bench:turn   an embedder slower than the search waits for (4 s)
 *
 * Nothing here touches a running hub or its data.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EmbeddingRequest, EmbeddingResponse, ModelInfo } from '@aeye/ai';
import { ActorId, mintId, PrepStep, type SessionId, type TurnId } from '@fnloom/core';
import { recordingPush, TEST_KEYS, testSettings } from '../packages/hub/src/api/testing/rig.ts';
import { hubModules } from '../packages/hub/src/boot/modules.ts';
import { startHub } from '../packages/hub/src/boot/start.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../packages/hub/src/execution/testing.ts';
import { memoryLog } from '../packages/hub/src/testing.ts';

const TURNS = Number(process.env['BENCH_TURNS'] ?? 10);
const EMBED_MS = Number(process.env['BENCH_EMBED_MS'] ?? 30);
const DIMENSIONS = 32;
const EMBED_MODEL: ModelInfo = {
  id: 'bench-embed', provider: SCRIPTED_AS, name: 'Bench embedder', tier: 'efficient', contextWindow: 2_048, maxOutputTokens: 0,
  capabilities: new Set(['embedding']), pricing: {}, embedding: { dimensions: DIMENSIONS },
};

/** A vector from a text's characters: the same text, the same vector. */
function vectorOf(text: string): number[] {
  const out = new Array<number>(DIMENSIONS).fill(0);
  for (let i = 0; i < text.length; i += 1) out[i % DIMENSIONS] = (out[i % DIMENSIONS] ?? 0) + text.charCodeAt(i);
  const norm = Math.hypot(...out) || 1;
  return out.map((value) => value / norm);
}

/** The scripted model, which also embeds, each call after `EMBED_MS`. */
class BenchProvider extends ScriptedProvider {
  embeds = 0;

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    this.embeds += 1;
    await new Promise((resolve) => setTimeout(resolve, EMBED_MS));
    const texts = request.texts ?? (request.inputs ?? []).map((input) => (typeof input === 'string' ? input : ''));
    return { model: EMBED_MODEL.id, embeddings: texts.map((text, index) => ({ embedding: vectorOf(text), index })) };
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fnloom-bench-turn-'));
const provider = new BenchProvider();
provider.models = [TEST_MODEL, EMBED_MODEL];
const { log, records } = memoryLog();
const base = testSettings();
const running = await startHub({
  port: 0, log, pushSender: recordingPush(), signals: false,
  keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
  settings: {
    ...base,
    hubEnv: {
      ...base.hubEnv, FNLOOM_DB_FILE: join(dir, 'hub.sqlite'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems'),
    },
    modelEnv: { ...base.modelEnv, FNLOOM_EMBEDDER_DOCUMENT: `${SCRIPTED_AS}/${EMBED_MODEL.id}`, FNLOOM_EMBEDDER_QUERY: `${SCRIPTED_AS}/${EMBED_MODEL.id}` },
    logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
  },
  modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL, EMBED_MODEL] }) }),
});

const ADA = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'Europe/London', locale: 'en-GB', now: Date.now() };
const { chat, store, api } = running.services;
await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: Date.now(), disabled: false });

/** Send a message and wait for its turn to settle; the turn's `chat.turn.prep` steps. */
async function turn(session: SessionId, parts: Parameters<typeof chat.turns.send>[0]['parts']): Promise<{ turn: TurnId; send: number; steps: readonly PrepStep[]; ms: number }> {
  provider.script(says('Noted.'));
  const started = performance.now();
  const sent = await chat.turns.send({ session, author: ADA, parts, client: { ...CLIENT, now: Date.now() } });
  const send = performance.now() - started;
  for (let i = 0; i < 3_000; i += 1) {
    if ((await store.table('turns').get(sent.turn))?.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const record = records.find((one) => one.msg === 'chat.turn.prep' && one['turn'] === sent.turn);
  const steps = PrepStep.array().safeParse(record?.['steps']);
  const ms = record?.['ms'];
  return { turn: sent.turn, send, steps: steps.success ? steps.data : [], ms: typeof ms === 'number' ? ms : Number.NaN };
}

const median = (values: readonly number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length === 0 ? Number.NaN : (sorted[Math.floor((sorted.length - 1) / 2)] ?? Number.NaN);
};

/** Each step's median start and duration over the turns, and the medians of the send call and the whole prep. */
function report(title: string, turns: ReadonlyArray<Awaited<ReturnType<typeof turn>>>): void {
  const names = [...new Set(turns.flatMap((one) => one.steps.map((step) => step.name)))];
  const rows = names.map((name) => {
    const found = turns.flatMap((one) => one.steps.filter((step) => step.name === name));
    return { step: name, start: median(found.map((step) => step.start)).toFixed(1), ms: median(found.map((step) => step.ms)).toFixed(1), after: found[0]?.after?.join(', ') ?? '' };
  }).toSorted((a, b) => Number(a.start) - Number(b.start));
  console.info(`\n${title}: ${String(turns.length)} turns, embedder ${String(EMBED_MS)} ms`);
  console.table(rows);
  console.info(`send call ${median(turns.map((one) => one.send)).toFixed(1)} ms · send to first token ${median(turns.map((one) => one.ms)).toFixed(1)} ms`);
}

try {
  const session = (await chat.sessions.create({ owner: ADA })).id;
  // an existing chat: a few earlier turns first (also warms the hub up)
  for (const text of ['Hello there.', 'What can you do?', 'Remember that I like short answers.', 'Thanks!']) await turn(session, [{ type: 'text', text }]);
  const plain = [];
  for (let i = 0; i < TURNS; i += 1) plain.push(await turn(session, [{ type: 'text', text: `What is on my list for today, number ${String(i)}?` }]));
  report("plain short message", plain);
  const withFile = [];
  for (let i = 0; i < TURNS; i += 1) {
    const ref = await api.content.put(new TextEncoder().encode(`# Notes ${String(i)}\n\nBuy milk.\n\n## Later\n\nCall Bo about the trip.\n`), 'text/markdown');
    withFile.push(await turn(session, [{ type: 'text', text: `Summarise these notes ${String(i)}.` }, { type: 'file', ref, name: `notes-${String(i)}.md` }]));
  }
  report('message with a text file', withFile);
  console.info(`embedder calls: ${String(provider.embeds)}`);
} finally {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
}
