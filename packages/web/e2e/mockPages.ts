/**
 * The system pages the mock hub lists (`MockPages`): the mcp and api systems' admin pages (MCP servers, API services)
 * the claude system's fleet and session pages (`/s/claude/…`) and the ollama system's page (`/s/ollama/servers`: one
 * instance, `desk`, running with three models on a 16 GB machine, its status and models answered here), each system's
 * client built from its folder as the hub would serve it, so the app draws them as it draws a live
 * system's; and, when the widgets system's client has been built (`buildWidgetsClient`), its saved widgets page.
 * Used by the mock e2e run (`withMock.ts`) and the UI features on the mock (`ui-tests/mock.ts`). `every` adds the
 * other systems' own pages (ollama's servers, artifacts' and images' libraries, schedule's calendar, fs's machines),
 * with an Ollama server's status and models to read, for the phone sweep (`npm run ui-tests:phone-overflow`).
 */
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemPageView, type InstanceView, type Json, type ReadFnArgs, type SystemPageInput } from '@fnloom/core';
import { buildClient } from '@fnloom/sdk/build';
import { api } from '@fnloom/system-api';
import { artifacts } from '@fnloom/system-artifacts';
import { claude } from '@fnloom/system-claude';
import { fs } from '@fnloom/system-fs';
import { images } from '@fnloom/system-images';
import { mcp } from '@fnloom/system-mcp';
import { OLLAMA_FNS, ollama } from '@fnloom/system-ollama';
import { schedule } from '@fnloom/system-schedule';
import { tasks } from '@fnloom/system-tasks';
import { triggers } from '@fnloom/system-triggers';
import { widgets } from '@fnloom/system-widgets';
import { existsSync } from 'node:fs';
import { instanceView } from '../src/admin/test/build2.ts';
import { MOCK_CLIENTS, WIDGETS_CLIENT } from './mockBuild6.ts';
import type { MockPages } from './mockHub.ts';
import { tasksInvoked, tasksRead } from './mockTasks.ts';

/** This checkout, so the builds of two checkouts' mock runs (worktrees side by side) never overwrite each other. */
const CHECKOUT = createHash('sha256').update(fileURLToPath(new URL('.', import.meta.url))).digest('hex').slice(0, 10);

/** Build the systems' clients and list their pages for the mock. */
export async function mockSystemPages(options: { readonly every?: boolean } = {}): Promise<MockPages> {
  // ollama's page is always there (its own UI features); `every` adds the other systems' own pages for the phone sweep
  const more = options.every === true ? [
    { name: 'artifacts', contract: artifacts }, { name: 'images', contract: images }, { name: 'schedule', contract: schedule }, { name: 'fs', contract: fs },
  ] : [];
  const systems: readonly { readonly name: string; readonly contract: { readonly pages: readonly SystemPageInput[] } }[] = [{ name: 'mcp', contract: mcp }, { name: 'api', contract: api }, { name: 'claude', contract: claude }, { name: 'ollama', contract: ollama }, { name: 'tasks', contract: tasks }, { name: 'triggers', contract: triggers }, ...more];
  const built = await Promise.all(systems.map(async ({ name, contract }) => {
    const outDir = join(tmpdir(), `harness-mock-clients-${CHECKOUT}`, name);
    await buildClient({ entry: fileURLToPath(new URL(`../../../systems/${name}/client/index.ts`, import.meta.url)), outDir });
    const client = { url: `/api${MOCK_CLIENTS}${name}/index.js`, hash: 'mock' };
    const pages = contract.pages.map((page) => SystemPageView.parse({ ...page, system: name, client }));
    return { pages, file: [`${name}/index.js`, join(outDir, 'index.js')] as const };
  }));
  // the widgets system's page draws from the client the mock serves for its charts
  const widgetsClient = { url: `/api${MOCK_CLIENTS}widgets/index.js`, hash: 'mock-widgets' };
  const widgetPages = existsSync(WIDGETS_CLIENT) ? widgets.pages.map((page) => SystemPageView.parse({ ...page, system: 'widgets', client: widgetsClient })) : [];
  return {
    pages: [...built.flatMap((one) => one.pages), ...widgetPages], instances: {}, read: (args) => ollamaRead(args) ?? tasksRead(args), invoked: tasksInvoked, clients: Object.fromEntries(built.map((one) => one.file)),
    systemInstances: { ollama: [OLLAMA_DESK] },
  };
}

// ─── the ollama page's instance ──────────────────────────────────────────────

/** qwen3:8b's digest in aeye's catalog, so the page finds it installed by digest as Ollama lists it. */
const QWEN_DIGEST = '500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41';
/** The mock's Ollama: running on this 16 GB machine, with a chat model offered, a small one, and EmbeddingGemma. */
const OLLAMA_MODELS: Json = {
  models: [
    { name: 'qwen3:8b', size: 5_225_000_000, digest: QWEN_DIGEST, family: 'qwen3', parameters: '8.2B', quantization: 'Q4_K_M', capabilities: ['chat', 'tools', 'reasoning'], contextLength: 40_960, servedWindow: 4_096, offered: true },
    { name: 'llama3.2:3b', size: 2_019_000_000, family: 'llama', parameters: '3.2B', quantization: 'Q4_K_M', capabilities: ['chat', 'tools'], contextLength: 131_072, servedWindow: 4_096, offered: false },
    { name: 'embeddinggemma:latest', size: 621_875_000, family: 'gemma3', parameters: '307.58M', quantization: 'BF16', capabilities: ['embedding'], servedWindow: 2_048, embeddingLength: 768, prefixes: { document: 'title: none | text: ', query: 'task: search result | query: ' }, offered: true },
  ],
};
const OLLAMA_STATUS: Json = {
  instance: 'desk', mode: 'managed', state: 'running', url: 'http://127.0.0.1:11435', version: '0.12.3', answering: true, pid: 4120, since: 1_765_400_000_000, restartsLastHour: 0,
  installed: { version: '0.12.3', binary: '/var/fnloom/systems/ollama/instances/desk/data/ollama/0.12.3/bin/ollama', asset: 'ollama-linux-amd64.tgz', sha256: 'f'.repeat(64), installedAt: 1_765_300_000_000 },
  binary: '/var/fnloom/systems/ollama/instances/desk/data/ollama/0.12.3/bin/ollama', modelsDir: '/var/fnloom/systems/ollama/instances/desk/data/models',
  pulls: [], offered: ['qwen3:8b', 'embeddinggemma:latest'], output: ['Listening on 127.0.0.1:11435 (version 0.12.3)'], memory: 16_000_000_000,
};
/** The ollama system's one instance, running and configured. */
const OLLAMA_DESK: InstanceView = instanceView({
  system: 'ollama', instance: 'desk', description: 'The desk machine', version: '0.1.0',
  config: { value: { server: { mode: 'managed', version: 'latest', port: 11_435, host: '127.0.0.1', autoStart: true }, offered: [{ model: 'qwen3:8b', decision: false }, { model: 'embeddinggemma:latest', decision: false }] }, version: 1, setBy: 'act_admin', setAt: 1_765_300_000_000 },
  dirs: undefined,
});

/** The ollama page's quiet reads: its instance's status and models. */
function ollamaRead(args: ReadFnArgs): Json | undefined {
  if (args.fn === OLLAMA_FNS.status) { return OLLAMA_STATUS; }
  if (args.fn === OLLAMA_FNS.models) { return OLLAMA_MODELS; }
  return undefined;
}
