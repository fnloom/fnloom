/**
 * A test extension that uses every extension point, recording what the hub did with each, so the tests prove
 * registration: an extra module, a replaced module, a table of its own, a store driver, a files store, a job queue backend, an identity
 * provider, a model-call hook, audit listeners, a metrics exporter and a log transport, a scheduled job, a web API
 * slice, an HTTP route, a marketplace source, hub fns, its own settings and a web bundle. Only tests import it; it never ships.
 */
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import type { LogRecord } from '@ayepi/log';
import { endpoint, spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { ADMIN_TAG, READ_TAG, type ActorId } from '@fnloom/core';
import { fn, g, type TypesOf } from '@fnloom/sdk';
import { z } from 'zod';
import type { HubModules } from '../../boot/index.ts';
import type { HubEvents } from '../../bus.ts';
import { storeQueueBackend } from '../../execution/queue-backends.ts';
import { fsFilesBackend } from '../../resources/storage.ts';
import { sqliteDriver } from '../../store/sqlite.ts';
import { extensionTable } from '../../store/extension-tables.ts';
import type { Telemetry } from '../../telemetry/index.ts';
import type { ExtensionHubFn } from '../hub-fns.ts';
import type { HubExtension } from '../index.ts';

/** The test extension's own table: notes by id, newest first by time. */
export const TEST_NOTES = extensionTable('test-extension', 'notes', {
  row: z.object({ id: z.string(), at: z.number().int(), text: z.string() }),
  key: ['id'],
  indexes: [['at']],
});

/** What the hub did with the extension's points. */
export interface Recorded {
  readonly stages: string[];
  readonly audit: Array<{ readonly event: string; readonly data: HubEvents[keyof HubEvents] }>;
  readonly modelCalls: string[];
  readonly logs: LogRecord[];
  readonly jobs: number[];
  telemetry?: Telemetry;
  /** What `hub/test_note` kept, and for whom. */
  readonly notes: Array<{ readonly text: string; readonly user: ActorId }>;
  /** Each key the key sign-in was asked about: the endpoint and the address. */
  readonly keys: Array<{ readonly endpoint: string; readonly from?: string | undefined }>;
  storeOpened: number;
  settings?: object;
}

/** A fresh record. */
export function recorded(): Recorded {
  return { stages: [], audit: [], modelCalls: [], logs: [], jobs: [], notes: [], keys: [], storeOpened: 0 };
}

/**
 * Its hub fns: `hub/test_note` (an admin's write, needing `audit.export`, in the rules group), `hub/test_peek` (a read
 * anyone runs without asking) and `hub/test_locked` (needing `telemetry.export`, which the tests' licenses don't grant).
 */
export function testHubFns(record: Recorded): ExtensionHubFn[] {
  const note = fn({
    description: 'Keep a note for the test extension: a line of text it records.',
    instructions: 'Use it when the person asks to keep a note. Say back what was kept.',
    args: g.obj({ text: g.text() }), returns: g.obj({ kept: g.num() }),
    examples: [{ args: { text: 'Buy milk.' }, note: 'One note.' }],
    tags: [ADMIN_TAG], group: 'rules',
  });
  const peek = fn({
    description: 'How many notes the test extension keeps.',
    args: g.obj({}), returns: g.obj({ notes: g.num() }),
    examples: [{ args: {}, note: 'Count them.' }],
    tags: [READ_TAG],
  });
  const locked = fn({ description: 'A fn the license never turns on.', args: g.obj({}), returns: g.obj({}), examples: [{ args: {}, note: 'Nothing.' }] });
  // typed by its declaration, so its implementation's args and result are the fn's own
  const noteFn: ExtensionHubFn<TypesOf<typeof note>> = {
    name: 'test_note', capability: 'audit.export', def: note,
    implement: () => ({ run: ({ text }, call) => { record.notes.push({ text, user: call.user.id }); return Promise.resolve({ kept: record.notes.length }); } }),
  };
  const peekFn: ExtensionHubFn<TypesOf<typeof peek>> = { name: 'test_peek', def: peek, implement: () => ({ run: () => Promise.resolve({ notes: record.notes.length }) }) };
  const lockedFn: ExtensionHubFn<TypesOf<typeof locked>> = { name: 'test_locked', capability: 'telemetry.export', def: locked, implement: () => ({ run: () => Promise.resolve({}) }) };
  return [noteFn, peekFn, lockedFn];
}

/** The test extension's settings (a fresh slice per extension, so one test's values never reach another's). */
export const testExtensionEnv = () => env({
  TEST_EXTENSION_LICENSE: z.string().optional().describe('The test extension\'s license.'),
  TEST_EXTENSION_GREETING: z.string().default('hello').describe('What the test extension\'s endpoint answers.'),
});

/** Its web API slice. */
const testSlice = spec({ endpoints: { testGreeting: endpoint({ method: 'GET', response: z.object({ greeting: z.string() }), ws: 'testGreeting' }) } });

/** The test extension, checking licenses against `publicKey`, recording into `record`. */
export function testExtension(publicKey: string, record: Recorded, options: { readonly replace?: Partial<HubModules> } = {}): HubExtension {
  return {
    name: 'test-extension',
    version: '1.2.3',
    capabilities: ['audit.export', 'store.test-driver', 'files.test-files', 'queue.test-queue', 'telemetry.export'],
    license: { publicKey, token: (settings, entered) => z.object({ TEST_EXTENSION_LICENSE: z.string().optional() }).parse(settings['test'] ?? {}).TEST_EXTENSION_LICENSE ?? entered },
    env: { test: testExtensionEnv() },
    modules: {
      testModule: ({ hub, settings }) => {
        record.settings = settings;
        return {
          services: { kind: 'test' },
          hooks: { work: { up: () => { record.stages.push(`work.up:${hub.capabilities.has('audit.export')}`); return Promise.resolve(); }, pre: () => { record.stages.push('work.pre'); return Promise.resolve(); } } },
        };
      },
    },
    ...(options.replace === undefined ? {} : { replaceModules: options.replace }),
    tables: [TEST_NOTES],
    storeDrivers: [{
      ...sqliteDriver, name: 'test-driver', capability: 'store.test-driver',
      connect: (storeOptions) => { record.storeOpened += 1; return sqliteDriver.connect(storeOptions); },
    }],
    filesStores: [{ ...fsFilesBackend, name: 'test-files', capability: 'files.test-files' }],
    queueBackends: [{ ...storeQueueBackend, name: 'test-queue', capability: 'queue.test-queue' }],
    identityProviders: [() => ({
      name: 'test-sign-in',
      routes: [{
        serve: (_req, res, path) => {
          if (path !== '/auth/test-sign-in') return Promise.resolve(false);
          res.writeHead(200, { 'content-type': 'text/plain' }).end('test sign-in');
          return Promise.resolve(true);
        },
      }],
    })],
    modelCallHooks: [() => ({
      name: 'test-policy',
      before: (call) => {
        record.modelCalls.push(`before:${call.model.id}`);
        return call.model.id === 'refused-model' ? { refuse: 'that model is not allowed here' } : undefined;
      },
      after: (call, end) => { record.modelCalls.push(`after:${call.model.id}:${end.status}`); },
    })],
    // a default model for one person
    modelDefaults: [() => ({ name: 'test-default', choose: ({ actor }) => (actor === 'act_defaulted' ? { model: 'defaulted-model' } : undefined) })],
    // a key sign-in: tst_good signs in as the first admin, scoped to two endpoints, tst_member as the first member (a
    // service account kept after a license lapsed); anything else is refused
    keySignIns: [({ hub }) => ({
      name: 'test-keys', prefix: 'tst_', capability: 'audit.export',
      verify: async (key, request) => {
        record.keys.push({ endpoint: request.endpoint, from: request.from });
        if (key === 'tst_member') {
          const member = (await hub.store.table('actors').find({ where: { kind: 'user' }, limit: 50 })).items.find((one) => one.kind === 'user' && one.role === 'member');
          return member?.kind === 'user' ? { user: { id: member.id, kind: 'user', name: member.name, email: member.email, role: 'member' }, scopes: ['hubCapabilities'], key: 'key2' } : undefined;
        }
        if (key !== 'tst_good') return undefined;
        const admin = (await hub.store.table('actors').find({ where: { kind: 'user' }, limit: 1 })).items[0];
        // the role it claims is the hub's to check: it reads the account again
        return admin?.kind === 'user' ? { user: { id: admin.id, kind: 'user', name: admin.name, email: admin.email, role: 'member' }, scopes: ['hubCapabilities', 'setHub*', 'signOut', 'me', 'refresh'], key: 'key1' } : undefined;
      },
    }), () => ({
      // a key sign-in whose capability the license doesn't grant: its keys are refused
      name: 'test-keys-off', prefix: 'off_', capability: 'telemetry.export',
      verify: () => { throw new Error('never asked while its capability is off'); },
    })],
    // a listener for every auditable event
    events: () => ({
      'auth.signed-in': (data) => { record.audit.push({ event: 'auth.signed-in', data }); },
      'auth.sign-in-refused': (data) => { record.audit.push({ event: 'auth.sign-in-refused', data }); },
      'auth.password-changed': (data) => { record.audit.push({ event: 'auth.password-changed', data }); },
      'admin.action': (data) => { record.audit.push({ event: 'admin.action', data }); },
      'permission.changed': (data) => { record.audit.push({ event: 'permission.changed', data }); },
      'vault.used': (data) => { record.audit.push({ event: 'vault.used', data }); },
      'model.call': (data) => { record.audit.push({ event: 'model.call', data }); },
      'mcp.call': (data) => { record.audit.push({ event: 'mcp.call', data }); },
      'context.decision': (data) => { record.audit.push({ event: 'context.decision', data }); },
      'source.audit': (data) => { record.audit.push({ event: 'source.audit', data }); },
      'worker.joined': (data) => { record.audit.push({ event: 'worker.joined', data }); },
      'worker.left': (data) => { record.audit.push({ event: 'worker.left', data }); },
      'worker.refused': (data) => { record.audit.push({ event: 'worker.refused', data }); },
      'worker.task': (data) => { record.audit.push({ event: 'worker.task', data }); },
      'worker.task.poisoned': (data) => { record.audit.push({ event: 'worker.task.poisoned', data }); },
      'system.audit': (data) => { record.audit.push({ event: 'system.audit', data }); },
      'record.refs': (data) => { record.audit.push({ event: 'record.refs', data }); },
    }),
    telemetry: {
      exporters: [() => ({ name: 'test-exporter', start: (telemetry) => { record.telemetry = telemetry; record.stages.push('exporter.start'); }, stop: () => { record.stages.push('exporter.stop'); } })],
      logTransports: [() => ({ name: 'test-transport', write: (logged) => { record.logs.push(logged); } })],
    },
    jobs: [() => ({ name: 'test.job', every: 60_000, run: () => { record.jobs.push(Date.now()); return Promise.resolve(); } })],
    apiSlices: [({ settings }) => plugin({ name: 'test.greeting', spec: testSlice }).handlers(() => ({
      testGreeting: () => ({ greeting: z.object({ TEST_EXTENSION_GREETING: z.string() }).parse(settings['test']).TEST_EXTENSION_GREETING }),
    }))],
    routes: [({ hub }) => ({
      serve: async (_req, res, path) => {
        if (path !== '/test-metrics') return false;
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(await hub.telemetry.registry.render());
        return true;
      },
    })],
    marketplaceSources: [() => ({
      name: 'test-source', capability: 'marketplace.public',
      search: () => Promise.resolve([{ name: 'test-system', description: 'A system from the test source.', install: { type: 'npm', spec: 'test-system@1.0.0' }, reviewed: true }]),
    })],
    hubFns: testHubFns(record),
    web: { dir: fileURLToPath(new URL('./web', import.meta.url)), entry: 'bundle.js' },
  };
}
