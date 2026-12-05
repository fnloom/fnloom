/**
 * The system pages the mock hub lists (`MockPages`): the mcp and api systems' admin pages (MCP servers, API services)
 * and the claude system's fleet and session pages (`/s/claude/…`), each system's client built from its folder as the
 * hub would serve it, so the app draws them as it draws a live
 * system's; and, when the widgets system's client has been built (`buildWidgetsClient`), its saved widgets page.
 * Used by the mock e2e run (`withMock.ts`) and the UI features on the mock (`ui-tests/mock.ts`).
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemPageView } from '@fnloom/core';
import { buildClient } from '@fnloom/sdk/build';
import { api } from '@fnloom/system-api';
import { claude } from '@fnloom/system-claude';
import { mcp } from '@fnloom/system-mcp';
import { widgets } from '@fnloom/system-widgets';
import { existsSync } from 'node:fs';
import { MOCK_CLIENTS, WIDGETS_CLIENT } from './mockBuild6.ts';
import type { MockPages } from './mockHub.ts';

/** Build the systems' clients and list their pages for the mock. */
export async function mockSystemPages(): Promise<MockPages> {
  const systems = [{ name: 'mcp', contract: mcp }, { name: 'api', contract: api }, { name: 'claude', contract: claude }] as const;
  const built = await Promise.all(systems.map(async ({ name, contract }) => {
    const outDir = join(tmpdir(), 'harness-mock-clients', name);
    await buildClient({ entry: fileURLToPath(new URL(`../../../systems/${name}/client/index.ts`, import.meta.url)), outDir });
    const client = { url: `/api${MOCK_CLIENTS}${name}/index.js`, hash: 'mock' };
    const pages = contract.pages.map((page) => SystemPageView.parse({ ...page, system: name, client }));
    return { pages, file: [`${name}/index.js`, join(outDir, 'index.js')] as const };
  }));
  // the widgets system's page draws from the client the mock serves for its charts
  const widgetsClient = { url: `/api${MOCK_CLIENTS}widgets/index.js`, hash: 'mock-widgets' };
  const widgetPages = existsSync(WIDGETS_CLIENT) ? widgets.pages.map((page) => SystemPageView.parse({ ...page, system: 'widgets', client: widgetsClient })) : [];
  return { pages: [...built.flatMap((one) => one.pages), ...widgetPages], instances: {}, read: () => undefined, clients: Object.fromEntries(built.map((one) => one.file)) };
}
