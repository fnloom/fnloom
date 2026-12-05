/**
 * The hub the handover test's runtimes run (`handover.test.ts`): this checkout's hub, saying it is the version
 * `FNLOOM_TEST_HUB_VERSION` names, with a model that needs no network and a test extension, each leaving a trace of
 * what this process did, one JSON line per event, in `<FNLOOM_DATA>/handover/`:
 *
 * - `jobs.log`: each firing of the scheduled job `test.tick` (every 2 s) this process ran, with its key;
 * - `slow.log`: the start and end of each run of the hub fn `hub/test_slow` (it waits `ms`) this process ran;
 * - `model.log`: each model request this process made, with the run it was for and which step it was.
 *
 * The model (`test-model`) is a script: asked in a chat for `slow <ms>`, it loads `hub/test_slow`, calls it with those
 * `ms`, then answers `Done.`, so an agent run waits on its fn call for as long as the test likes.
 * `FNLOOM_TEST_HUB_FAIL=1` makes it stop at once, as a broken release would.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Chunk, Request } from '@aeye/core';
import { loadEnv } from '@ayepi/env/load';
import { logger } from '@ayepi/log';
import { READ_TAG } from '@fnloom/core';
import { fn, g } from '@fnloom/sdk';
import { HUB_INFO } from '../../packages/hub/src/boot/info.ts';
import { calls, HUB_SETTINGS, hubModules, prepareExtensions, SCRIPTED_AS, ScriptedProvider, says, startHub, TEST_MODEL } from '../../packages/hub/src/extend-testing.ts';
import type { HubExtension } from '../../packages/hub/src/extend.ts';

if (process.env['FNLOOM_TEST_HUB_FAIL'] === '1') {
  console.error('handover-hub: failing on purpose');
  process.exit(1);
}
const version = process.env['FNLOOM_TEST_HUB_VERSION'];
if (version !== undefined && version !== '') Reflect.set(HUB_INFO, 'version', version);

HUB_SETTINGS.set({ ...loadEnv({ files: [] }), ...process.env });
const settings = (await import('../../packages/hub/src/boot/env.ts')).parseHubSettings();
const traces = join(settings.hubEnv.FNLOOM_DATA, 'handover');
mkdirSync(traces, { recursive: true });
const trace = (file: string, entry: object): void => { appendFileSync(join(traces, file), `${JSON.stringify({ pid: process.pid, version: HUB_INFO.version, at: Date.now(), ...entry })}\n`); };

/** The text of a message's content. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '')).join(' ');
  return '';
}

/** The script: load the fn, call it, answer. */
function reply(request: Request): Chunk[] {
  const messages = request.messages;
  const results = messages.filter((message) => message.role === 'tool').length;
  const asked = [...messages].reverse().find((message) => message.role === 'user');
  const ms = Number(/slow (\d+)/.exec(textOf(asked?.content))?.[1] ?? '1000');
  const step = results === 0 ? 'load' : results === 1 ? 'call' : 'answer';
  trace('model.log', { step, ms });
  if (step === 'load') return calls([['hub__fns_load', { fns: ['hub/test_slow'] }]]);
  if (step === 'call') return calls([['hub__test_slow', { ms }]]);
  return says('Done.');
}

const provider = new ScriptedProvider();
// a reply for every request, made when it arrives (the request is the last one the provider kept)
for (let i = 0; i < 10_000; i += 1) provider.script(() => reply(provider.requests.at(-1) ?? { messages: [] }));

const slow = fn({
  description: 'A slow run for the handover test: it records when it starts and ends, and which hub process ran it.',
  args: g.obj({ ms: g.num() }), returns: g.obj({ pid: g.num() }),
  examples: [{ args: { ms: 1000 }, note: 'One second.' }],
  tags: [READ_TAG],
});

const handover: HubExtension = {
  name: 'handover-test', version: '1.0.0',
  jobs: [() => ({ name: 'test.tick', every: 2_000, run: (_signal, info) => { trace('jobs.log', { key: info.key }); return Promise.resolve(); } })],
  hubFns: [{
    name: 'test_slow', def: slow,
    implement: () => ({
      run: async ({ ms }, call) => {
        trace('slow.log', { run: call.run, phase: 'start' });
        await new Promise((resolve) => setTimeout(resolve, Number(ms)));
        trace('slow.log', { run: call.run, phase: 'end' });
        return { pid: process.pid };
      },
    }),
  }],
};

const extensions = await prepareExtensions([handover], { env: {}, hubKeys: new Set(), now: Date.now(), log: logger });
await startHub({
  modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }), settings, extensions, signals: true,
});
