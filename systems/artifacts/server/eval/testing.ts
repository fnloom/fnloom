/** Test helpers: the artifacts system on a test hub whose models answer eval calls by a rule on each item's text. */
import { reject } from '@ayepi/core';
import { ContentRef, Json, mintId, ResourceRecord, type DecisionAnswer, type HubModelInfo, type LlmForwardChunk } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { z } from 'zod';
import { artifacts, type ArtifactsConfigValue } from '../../shared/index.ts';
import { artifactsEnv } from '../env.ts';
import { createArtifactsImpl } from '../impl.ts';
import { RunUploads } from '../outputs.ts';

export type Kit = TestSystem<'artifacts', (typeof artifacts)['defs']>;

/** A model in one of the hub's roles. */
export const model = (role: 'decide' | 'chat' | 'describe', more: Partial<HubModelInfo> = {}): HubModelInfo => ({
  id: `test-${role}`, provider: 'openrouter', name: `Test ${role}`, capabilities: role === 'decide' ? ['decision', 'vision'] : ['chat', 'vision', 'streaming'],
  tier: 'efficient', contextWindow: 200_000, pricing: { input: 1, output: role === 'decide' ? 0 : 5 }, roles: [role], ...more,
});

/** An answer to one item: the pick with how sure, or a text; undefined leaves the item out. */
export type Rule = (text: string, field: number, by: 'decide' | 'chat') => { pick: string; sure?: number } | string | undefined;

/** One call a model got: what kind, its item texts, how many pictures, and everything it read. */
export interface EvalCall { readonly by: 'decide' | 'chat'; readonly items: string[]; readonly pictures: number; readonly read: string }

/** The items of a prompt, in order. */
const itemsIn = (text: string): string[] => [...text.matchAll(/<item n="\d+">\n([\s\S]*?)\n<\/item>/g)].map((match) => match[1] ?? '');

/** A streamed answer. */
export async function* said(text: string, cost: number): AsyncGenerator<LlmForwardChunk> {
  yield await Promise.resolve({ type: 'chunk', chunk: { content: text } });
  yield { type: 'chunk', chunk: { finishReason: 'stop' } };
  yield { type: 'done', usage: { input: 1, output: 1 }, cost, interaction: mintId('llmInteraction'), model: 'test' };
}

/** What an item's subagent was handed, and what it gives back. */
export interface Handed { readonly item: string; readonly command: string; readonly fns: readonly string[]; readonly limits: Json; readonly key: string }
export interface Handback { readonly answer: string; readonly status?: 'done' | 'stopped' | 'cancelled'; readonly reason?: string; readonly calls?: ReadonlyArray<{ fn: string; count: number; failed: number; open?: number }>; readonly cost?: number }

export interface EvalKit { readonly kit: Kit; readonly calls: EvalCall[]; readonly handed: Handed[]; rule: Rule; before?: (() => Promise<void>) | undefined }

export interface EvalKitOptions { readonly models?: readonly HubModelInfo[]; readonly config?: ArtifactsConfigValue; readonly cost?: number; readonly cache?: string;
  /** The fns the person may use (false: there, but it can't be used now), and what an item's subagent does. */
  readonly fns?: Readonly<Record<string, boolean>>;
  /** What a call that isn't about packed items answers (a summary, a rewrite), from all it read. */
  readonly write?: (read: string) => string; readonly subagent?: (handed: Handed) => Handback | Promise<Handback>;
}

/** Serve the system with models that answer by `rule`. */
export async function evalKit(rule: Rule, options: EvalKitOptions = {}): Promise<EvalKit> {
  const uploads = new RunUploads('.harness-test/artifacts-eval');
  const mermaid = { check: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };
  const impl = createArtifactsImpl({ settings: artifactsEnv.parse(), mermaid, uploads, ...(options.cache === undefined ? {} : { cache: options.cache }) });
  const kit = await testHub(artifacts, impl, { serve: { files: uploads.factory }, ...(options.config === undefined ? {} : { config: options.config }) });
  const calls: EvalCall[] = [];
  const handed: Handed[] = [];
  const made: EvalKit = { kit, calls, handed, rule };
  const cost = options.cost ?? 0.001;
  const { hub: fake } = kit;
  const kept = new Map<string, ContentRef>();
  fake.onModels = () => Promise.resolve([...options.models ?? [model('decide'), model('chat'), model('describe')]]);
  fake.onModel = async (forward) => {
    if (forward.modality !== 'decide' || typeof forward.input !== 'string') { throw new Error(`not a decision call: ${forward.modality}`); }
    const items = itemsIn(forward.input);
    calls.push({ by: 'decide', items, pictures: forward.images?.length ?? 0, read: forward.input });
    await made.before?.();
    const answers: Record<string, DecisionAnswer> = {};
    for (const [name, question] of Object.entries(forward.questions)) {
      const [, item, field] = /^i(\d+)_(\d+)$/.exec(name) ?? [];
      const says = made.rule(items[Number(item) - 1] ?? '', Number(field) - 1, 'decide');
      if (says === undefined) { continue; }
      const [pick, sure] = typeof says === 'string' ? [says, 0.99] : [says.pick, says.sure ?? 0.99];
      if (question.type === 'choice') { answers[name] = { type: 'choice', choice: pick, confidence: sure, probabilities: { [pick]: sure } }; }
      if (question.type === 'score') { answers[name] = { type: 'score', score: Number(pick), confidence: sure, probabilities: [] }; }
    }
    return { modality: 'decide', answers, cost, model: 'test', call: mintId('modelCall') };
  };
  fake.onLlm = (forward) => {
    const read = JSON.stringify(forward.request.messages);
    const parts = forward.request.messages.flatMap((message) => (typeof message.content === 'string' ? [{ type: 'text', content: message.content }] : message.content ?? []));
    const text = parts.map((part) => (part.type === 'text' && 'content' in part && typeof part.content === 'string' ? part.content : '')).join('\n');
    if (options.write !== undefined && !text.includes('<item n=')) {
      calls.push({ by: 'chat', items: [], pictures: 0, read: text });
      return said(options.write(text), cost);
    }
    const items = itemsIn(text);
    calls.push({ by: 'chat', items, pictures: parts.filter((part) => part.type === 'image').length, read });
    const schema = JSON.stringify(forward.request.responseFormat ?? '');
    const fields = [...new Set([...schema.matchAll(/"a(\d+)":/g)].map((match) => Number(match[1])))];
    const answers = items.flatMap((item, index) => {
      const given = fields.map((field) => [`a${String(field)}`, made.rule(item, field - 1, 'chat')] as const);
      return given.some(([, one]) => one === undefined) ? [] : [{ n: index + 1, ...Object.fromEntries(given.map(([name, one]) => [name, typeof one === 'object' ? one.pick : one])) }];
    });
    return said(JSON.stringify({ answers }), cost);
  };
  fake.onResource = (read) => {
    const ref = kept.get(read.uri);
    if (ref === undefined) { return Promise.reject(reject(404, 'NOT_FOUND', 'no such resource')); }
    return Promise.resolve({ stat: { uri: read.uri, name: 'x', type: 'file', mime: ref.mime, size: ref.size, version: 'v1' }, bytes: ref });
  };
  fake.onCall = async (call) => {
    await fake.peer().call('child', { parent: call.parent, key: call.key, run: mintId('run') });
    if (call.fn === hub.fns.fns_get.name) {
      const { fn } = z.object({ fn: z.string() }).parse(call.args);
      const there = options.fns?.[fn];
      if (there === undefined) { return { status: 'failed', error: { class: 'caller', code: 'not-found', message: `no such fn ${fn}` } }; }
      return { status: 'done', result: Json.parse({ fn, kind: 'native', description: `Does ${fn}.`, version: 1, available: there, ...(there ? {} : { blocked: { code: 'other-system', reason: 'its system is off' } }) }) };
    }
    if (call.fn === hub.fns.subagent.name) {
      const args = z.object({ command: z.string(), fns: z.array(z.string()), limits: Json }).parse(call.args);
      const one: Handed = { ...args, item: /<item>\n([\s\S]*)\n<\/item>/.exec(args.command)?.[1] ?? '', key: call.key };
      handed.push(one);
      const back = await options.subagent?.(one) ?? { answer: '' };
      return { status: 'done', result: Json.parse({ status: 'done', calls: [], steps: 1, modelCalls: 1, tokens: 1, cost: 0.001, time: 1, run: mintId('run'), session: mintId('session'), limits: { maxSpend: 1, timeout: 1000, depth: 0 }, ...back }) };
    }
    if (call.fn !== hub.fns.resource_import.name) { return fake.fns.settle(call) ?? { status: 'done', result: null }; }
    const args = z.object({ path: z.string(), name: z.string(), content: ContentRef }).parse(call.args);
    const uri = `hub://resources/${args.path}/${args.name}`;
    kept.set(uri, args.content);
    return { status: 'done', result: Json.parse(ResourceRecord.parse({ uri, system: 'hub', stat: { uri, name: args.name, type: 'file', size: args.content.size, mime: args.content.mime, version: 'h' }, links: [], seenAt: 1 })) };
  };
  return made;
}
