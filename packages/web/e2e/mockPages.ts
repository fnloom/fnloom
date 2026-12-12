/**
 * The system pages the mock hub lists (`MockPages`): the mcp and api systems' admin pages (MCP servers, API services)
 * and the claude system's fleet and session pages (`/s/claude/…`), each system's client built from its folder as the
 * hub would serve it, so the app draws them as it draws a live
 * system's; and, when the widgets system's client has been built (`buildWidgetsClient`), its saved widgets page.
 * Used by the mock e2e run (`withMock.ts`) and the UI features on the mock (`ui-tests/mock.ts`). `every` adds the
 * other systems' own pages (ollama's servers, artifacts' and images' libraries, schedule's calendar, fs's machines),
 * with an Ollama server's status and models to read, for the phone sweep (`npm run ui-tests:phone-overflow`).
 */
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemPageView, type SystemPageInput } from '@fnloom/core';
import { buildClient } from '@fnloom/sdk/build';
import type { Json, ReadFnArgs } from '@fnloom/core';
import { api } from '@fnloom/system-api';
import { artifacts } from '@fnloom/system-artifacts';
import { claude } from '@fnloom/system-claude';
import { fs } from '@fnloom/system-fs';
import { images } from '@fnloom/system-images';
import { mcp } from '@fnloom/system-mcp';
import { ollama } from '@fnloom/system-ollama';
import { schedule } from '@fnloom/system-schedule';
import { widgets } from '@fnloom/system-widgets';
import { existsSync } from 'node:fs';
import { MOCK_CLIENTS, WIDGETS_CLIENT } from './mockBuild6.ts';
import type { MockPages } from './mockHub.ts';

/** This checkout, so the builds of two checkouts' mock runs (worktrees side by side) never overwrite each other. */
const CHECKOUT = createHash('sha256').update(fileURLToPath(new URL('.', import.meta.url))).digest('hex').slice(0, 10);

/** Build the systems' clients and list their pages for the mock. */
export async function mockSystemPages(options: { readonly every?: boolean } = {}): Promise<MockPages> {
  const more = options.every === true ? [
    { name: 'ollama', contract: ollama }, { name: 'artifacts', contract: artifacts }, { name: 'images', contract: images },
    { name: 'schedule', contract: schedule }, { name: 'fs', contract: fs },
  ] : [];
  const systems: readonly { readonly name: string; readonly contract: { readonly pages: readonly SystemPageInput[] } }[] = [{ name: 'mcp', contract: mcp }, { name: 'api', contract: api }, { name: 'claude', contract: claude }, ...more];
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
  return { pages: [...built.flatMap((one) => one.pages), ...widgetPages], instances: {}, read: options.every === true ? ollamaRead : () => undefined, clients: Object.fromEntries(built.map((one) => one.file)) };
}

/** An Ollama server running on the instance its config page set up, with a model being pulled and some output. */
const OLLAMA_STATUS: Json = {
  instance: 'main', mode: 'managed', state: 'running', url: 'http://127.0.0.1:11435', version: '0.12.3', answering: true, pid: 48_213,
  since: Date.UTC(2026, 11, 10, 8, 30), restartsLastHour: 0,
  installed: { version: '0.12.3', binary: '/var/fnloom/ollama/0.12.3/bin/ollama', asset: 'ollama-linux-amd64.tgz', sha256: 'a3f1c09b7e2d5c0991d433aab7e2a3f1c09b7e2d5c0991d433aab7e2a3f1c09b', installedAt: Date.UTC(2026, 11, 1) },
  binary: '/var/fnloom/ollama/0.12.3/bin/ollama', modelsDir: '/var/fnloom/ollama/models/blobs/sha256-a3f1c09b7e2d',
  pulls: [], offered: ['qwen3:8b', 'embeddinggemma:latest'],
  output: ['time=2026-12-10T08:30:12.441Z level=INFO source=routes.go:1331 msg="Listening on 127.0.0.1:11435 (version 0.12.3)"', 'time=2026-12-10T08:30:12.502Z level=INFO source=gpu.go:217 msg="looking for compatible GPUs"'],
};

/** The models on that server: a chat model offered, one not, and the embedder. */
const OLLAMA_MODELS: Json = {
  models: [
    { name: 'qwen3:8b', size: 5_225_000_000, digest: 'sha256:500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41', family: 'qwen3', parameters: '8.2B', quantization: 'Q4_K_M', capabilities: ['chat', 'tools', 'reasoning'], contextLength: 40_960, servedWindow: 4_096, offered: true },
    { name: 'llama3.2:3b-instruct-q4_K_M', size: 2_019_000_000, family: 'llama', parameters: '3.2B', capabilities: ['chat', 'tools'], contextLength: 131_072, servedWindow: 4_096, offered: false },
    { name: 'embeddinggemma:latest', size: 621_000_000, family: 'gemma3', parameters: '307M', capabilities: ['embedding'], servedWindow: 2_048, embeddingLength: 768, offered: true },
  ],
};

/** An Ollama server's quiet reads: its status and its models. */
function ollamaRead(args: ReadFnArgs): Json | undefined {
  if (args.fn === 'ollama/status') { return OLLAMA_STATUS; }
  if (args.fn === 'ollama/models') { return OLLAMA_MODELS; }
  return undefined;
}
