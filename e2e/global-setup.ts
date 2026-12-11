/**
 * Boots the stack once for the whole e2e run (unless `FNLOOM_E2E_URL` points at one already running): hub, fs,
 * input, the database fleet (`main`, a new SQLite file; `shop`, an existing one with the fixture shop;
 * `work`, the projects/owners sample), the web system when `TAVILY_API_KEY` is set, and the ollama system offering
 * EmbeddingGemma (the hub's default embedder) when an Ollama answers at `FNLOOM_E2E_OLLAMA`. The admin goes live with the
 * systems it paired, then its URL and admin account go to the tests through vitest's `provide`. The data folder
 * starts empty each run, so the suite is repeatable. Process output goes to `<data>/stack.log`.
 */
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { liveModels } from '@fnloom/sdk/server/testing';
import BetterSqlite3 from 'better-sqlite3';
import type { TestProject } from 'vitest/node';
import { signIn } from '../scripts/hub-client.ts';
import { fsConfig, ROOT, startStack, type Stack } from '../scripts/stack.ts';
import { PROJECTS_SQL, SHOP_SQL } from '../systems/database/server/fixture.ts';
import { LOCAL_SEARCH_MODEL } from '../systems/ollama/shared/index.ts';
import type { DatabaseConfig } from '../systems/database/shared/shapes.ts';
import { e2eEnv } from './env.ts';
import { goLiveAll } from './review.ts';

/** What both e2e databases share: writable, schema changes allowed, not enriched, for everyone. */
const E2E_DATABASE: Pick<DatabaseConfig, 'data' | 'schema' | 'enrich' | 'audience'> = { data: 'read-write', schema: 'allowed', enrich: { on: false }, audience: { visibility: 'public', with: [] } };

declare module 'vitest' {
  export interface ProvidedContext {
    /** The hub under test and its admin account. */
    e2eHub: { url: string; email: string; password: string };
  }
}

let stack: Stack | undefined;

/** Whether an Ollama answers at an address (its version endpoint), within a few seconds. */
async function answers(url: string): Promise<boolean> {
  try { return (await fetch(new URL('/api/version', url), { signal: AbortSignal.timeout(3_000) })).ok; } catch { return false; }
}

export async function setup(project: TestProject): Promise<void> {
  const settings = e2eEnv.parse();
  const credentials = { email: settings.FNLOOM_E2E_EMAIL, password: settings.FNLOOM_E2E_PASSWORD };
  if (settings.FNLOOM_E2E_URL !== undefined) {
    project.provide('e2eHub', { url: settings.FNLOOM_E2E_URL, ...credentials });
    return;
  }
  const data = resolve(ROOT, settings.FNLOOM_E2E_DATA);
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  const seeded = (name: string, sql: string): string => {
    const file = join(data, name);
    const db = new BetterSqlite3(file);
    db.exec(sql);
    db.close();
    return file;
  };
  const shop = seeded('shop.db', SHOP_SQL);
  const work = seeded('work.db', PROJECTS_SQL);
  const log = join(data, 'stack.log');
  const ollama = await answers(settings.FNLOOM_E2E_OLLAMA);
  stack = await startStack({
    port: settings.FNLOOM_E2E_PORT, data, admin: credentials, build: false, watch: false, timeout: settings.FNLOOM_E2E_START_TIMEOUT,
    only: new Set(['hub', 'fs', 'database', 'input', 'widgets', 'code', 'api', 'claude', ...(settings.TAVILY_API_KEY === undefined ? [] : ['web-system'] as const), ...(ollama ? ['ollama'] as const : [])]),
    systems: {
      fs: fsConfig(ROOT),
      ...(ollama ? { ollama: { server: { mode: 'url' as const, url: settings.FNLOOM_E2E_OLLAMA }, offered: [{ model: LOCAL_SEARCH_MODEL }] } } : {}),
      databases: {
        main: { ...E2E_DATABASE, label: 'Scratch', connection: { kind: 'sqlite-new', path: 'scratch.db' } },
        shop: { ...E2E_DATABASE, label: 'Shop', connection: { kind: 'sqlite-file', path: shop } },
        work: { ...E2E_DATABASE, label: 'Projects', connection: { kind: 'sqlite-file', path: work } },
      },
    },
    hubEnv: { FNLOOM_LOG_FILES: 'false', FNLOOM_DEFAULT_MODEL: liveModels()[0] ?? '' },
    output: (component, line) => { appendFileSync(log, `${component.padEnd(9)} ${line}\n`); },
  });
  // the systems the stack paired wait for review; the admin goes live with them, as on the review page
  const me = await signIn(stack.url, credentials);
  try { await goLiveAll(me); } finally { me.close(); }
  project.provide('e2eHub', { url: stack.url, ...credentials });
}

export async function teardown(): Promise<void> {
  await stack?.stop();
}
