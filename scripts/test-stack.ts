/**
 * `npm run test:stack`: a development stack with the test account and the fixture databases the e2e suite uses, kept
 * running until Ctrl+C. Unlike `npm run e2e` it keeps its data between runs (`FNLOOM_TEST_DATA`, default
 * `.harness-test/dev`), and the fixture databases are only created when missing. Settings come from the environment:
 *
 *   FNLOOM_TEST_PORT       the hub's port (default 4340)
 *   FNLOOM_TEST_DATA       the data folder (default .harness-test/dev)
 *   FNLOOM_TEST_EMAIL / FNLOOM_TEST_PASSWORD   the test account (default e2e@harness.local / e2e-admin-password),
 *                           made on first start; it is the hub's admin
 *   FNLOOM_TEST_ALSO       more systems to run besides hub, fs, database and input (a comma list of npm run dev's components: web-system,widgets)
 */
import { existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env } from '@ayepi/env';
import BetterSqlite3 from 'better-sqlite3';
import { z } from 'zod';
import { COMPONENTS } from './dev-env.ts';
import { fsConfig, ROOT, startStack } from './stack.ts';
import { PROJECTS_SQL, SHOP_SQL } from '../systems/database/server/fixture.ts';
import type { DatabaseConfig } from '../systems/database/shared/shapes.ts';

const testEnv = env({
  FNLOOM_TEST_PORT: z.coerce.number().int().min(4301).max(65535).default(4340),
  FNLOOM_TEST_DATA: z.string().default('.harness-test/dev'),
  FNLOOM_TEST_EMAIL: z.email().default('e2e@harness.local'),
  FNLOOM_TEST_PASSWORD: z.string().min(10).default('e2e-admin-password'),
  FNLOOM_TEST_ALSO: z.string().default('').transform((list) => list.split(',').map((name) => name.trim()).filter((name) => name !== '')).pipe(z.array(z.enum(COMPONENTS))),
});

/** The same database settings the e2e suite gives its fixtures: writable, schema changes allowed, for everyone. */
const TEST_DATABASE: Pick<DatabaseConfig, 'data' | 'schema' | 'enrich' | 'audience'> = {
  data: 'read-write', schema: 'allowed', enrich: { on: false }, audience: { visibility: 'public', with: [] },
};

const settings = testEnv.parse();
const data = resolve(ROOT, settings.FNLOOM_TEST_DATA);
mkdirSync(data, { recursive: true });

/** Create a fixture database once; later runs keep whatever the developer changed in it. */
const seed = (name: string, sql: string): string => {
  const file = join(data, name);
  if (!existsSync(file)) {
    const db = new BetterSqlite3(file);
    db.exec(sql);
    db.close();
  }
  return file;
};
const shop = seed('shop.db', SHOP_SQL);
const work = seed('work.db', PROJECTS_SQL);
const log = join(data, 'stack.log');

const stack = await startStack({
  port: settings.FNLOOM_TEST_PORT,
  data,
  admin: { email: settings.FNLOOM_TEST_EMAIL, password: settings.FNLOOM_TEST_PASSWORD },
  build: true,
  watch: false,
  only: new Set(['hub', 'fs', 'database', 'input', ...settings.FNLOOM_TEST_ALSO]),
  systems: {
    fs: fsConfig(ROOT),
    databases: {
      main: { ...TEST_DATABASE, label: 'Scratch', connection: { kind: 'sqlite-new', path: 'scratch.db' } },
      shop: { ...TEST_DATABASE, label: 'Shop', connection: { kind: 'sqlite-file', path: shop } },
      work: { ...TEST_DATABASE, label: 'Projects', connection: { kind: 'sqlite-file', path: work } },
    },
  },
  hubEnv: { FNLOOM_LOG_FILES: 'false' },
  output: (component, line) => { appendFileSync(log, `${component.padEnd(9)} ${line}\n`); },
});

console.log(`test stack ready\n  local: ${stack.url}\n  network: ${stack.lanUrls.join(', ') || '(none)'}\n  account: ${settings.FNLOOM_TEST_EMAIL} / ${settings.FNLOOM_TEST_PASSWORD}\n  data: ${data}\n  log: ${log}`);

const shutdown = async (): Promise<void> => {
  await stack.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
await new Promise(() => undefined);
