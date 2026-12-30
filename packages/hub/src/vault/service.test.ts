/**
 * The vault on a hub with every real module (an in-memory database): declaring, the set form's sealing and versions,
 * who may see, change and use an entry (shared, per person, either, a group's value between), the reads a system makes
 * for a run (its grant, the run's person, the hosts), the audit and the audited reveal, the guard holding every secret
 * value from start to rotation to removal, and the run service refusing a placeholder its person may not use, masking a
 * secret in a run's args and outcome, and keeping a fn whose needs have no value from running.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { PeopleRules } from '../access/people.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, personalCapabilities, VaultName, QualifiedName, SystemName, vaultPlaceholder, type FnRecord, type Json, type RunId, type UserView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, severalPeople, TEST_KEYS, testSettings, webRig, type WebRig } from '../api/testing/rig.ts';
import { openPersonTurn } from '../api/web/access.ts';
import { FaultyStore, memoryLog, ReadCountingStore } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL } from '../execution/testing.ts';
import { HubRunService } from '../execution/runs.ts';
import type { RunningHub } from '../boot/index.ts';
import type { HubEvents } from '../bus.ts';
import { hubModules } from '../boot/modules.ts';
import { startHub } from '../boot/start.ts';
import { allRows } from '../store/rows.ts';
import { VaultRefused, type VaultAsker, type VaultFn } from './index.ts';
import { StoreVaultService } from './service.ts';
import { vaultHandlers } from '../api/web/vault.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-vault-'));
let running: RunningHub;
let web: WebRig;
let webAs: ReturnType<WebRig['as']>;
const ADA = ActorId.parse(mintId('actor'));
const BOB = ActorId.parse(mintId('actor'));
const CAROL = ActorId.parse(mintId('actor'));
const DAVE = ActorId.parse(mintId('actor'));
const TEAM = ActorId.parse(mintId('actor'));
const KEY = 'sk-or-v1-abcdef0123456789abcdef0123456789';
const OTHER_KEY = 'sk-or-v1-ffffffffffff00000000111111112222';
const CODE = SystemName.parse('code');
const API = SystemName.parse('api');

const view = (id: ActorId, name: string, role: 'admin' | 'member'): UserView => ({ id, kind: 'user', name, email: `${name.toLowerCase()}@example.com`, role, timeZone: 'UTC' });

beforeAll(async () => {
  const base = testSettings();
  // Ada, Bob, Carol and Dave share entries: a hub for several people
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false, extensions: { loaded: [], capabilities: severalPeople() },
    keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: new ScriptedProvider() }, models: [TEST_MODEL] }) }),
  });
  // a signed-in admin for the web API, made while the hub has no one yet
  web = await webRig({ hub: running.services });
  webAs = web.as(await web.admin());
  const actors = running.services.store.table('actors');
  await actors.insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  for (const [id, name] of [[BOB, 'Bob'], [CAROL, 'Carol'], [DAVE, 'Dave']] as const) {
    await actors.insert({ id, kind: 'user', name, about: '', email: `${name.toLowerCase()}@example.com`, role: 'member', createdAt: 1, disabled: false });
  }
  await actors.insert({ id: TEAM, kind: 'group', name: 'Team', about: '', createdAt: 1, disabled: false });
  await running.services.store.table('memberships').insert({ group: TEAM, user: DAVE, addedBy: ADA, addedAt: 1 });
});

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

const vault = () => running.services.vault;
const as = (actor: ActorId, options?: { actingAs?: boolean }): Promise<VaultAsker> => vault().asker(actor, options);
/** A fn record that needs these entries (what the catalog keeps for a saved code fn). */
const fnNeeding = (name: string, needs: NonNullable<FnRecord['decl']['needs']>): VaultFn => ({ name: QualifiedName.parse(name), decl: { needs } });
/** The audit rows of an entry, oldest first. */
const audit = async (entry: string) => (await allRows(running.services.store.table('vaultUses'), { where: { entry } })).sort((a, b) => a.at - b.at);
/** A text in pieces of `size` characters, as a model streams it. */
const chunks = (text: string, size: number): string[] => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

describe('declaring', () => {
  it('makes a pending entry from a fn\'s need, owned by whoever saved it, and asks the admins for a shared secret', async () => {
    const told: Array<HubEvents['vault.used']> = [];
    const stop = running.services.bus.subscribe('vault.used', (event) => { told.push(event); });
    await vault().ensureNeeds([{ name: 'openrouter_key', description: 'An OpenRouter API key.', hosts: ['OpenRouter.ai'] }], { fn: QualifiedName.parse('code/credits_left'), owner: BOB });
    const entry = await vault().get('openrouter_key', await as(BOB));
    expect(entry).toMatchObject({ owner: BOB, secret: true, per: 'shared', hosts: ['openrouter.ai'], pending: true, mayUse: true, mayChange: false, mayManage: true, placeholder: vaultPlaceholder('openrouter_key') });
    expect(entry.origin.fns).toEqual(['code/credits_left']);
    const asks = await allRows(running.services.store.table('notifications'), { where: { user: ADA } });
    expect(asks.find((n) => n.key === 'vault:openrouter_key')).toMatchObject({ reason: 'vault', read: false, link: { vault: 'openrouter_key', target: 'shared' } });
    // Bob can't set a shared secret: the admins were asked, not him
    expect(asks.some((n) => n.user === BOB)).toBe(false);
    expect((await audit('openrouter_key')).map((row) => row.action)).toEqual(['declare']);
    // each audit row is also the auditable event `vault.used`, never with a value's characters
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
    expect(told.map((event) => event.use.action)).toEqual(['declare']);
    expect(told.every((event) => !('last4' in event.use))).toBe(true);
  });

  it('links a second declarer of the same type, holds a new host for an admin, and refuses another type', async () => {
    await vault().ensureNeeds([{ name: 'openrouter_key', hosts: ['evil.example.com'] }], { fn: QualifiedName.parse('code/other'), owner: CAROL });
    const entry = await vault().entry('openrouter_key');
    expect(entry?.origin.fns).toEqual(['code/credits_left', 'code/other']);
    expect(entry?.hosts).toEqual(['openrouter.ai']);
    expect(await vault().needProblems([{ name: 'openrouter_key', type: { name: 'obj', props: { key: { type: { name: 'text' } } } } }])).toEqual([
      expect.stringContaining('`openrouter_key` is a text, but this reads it as an object { key }'),
    ]);
    await expect(vault().declare({ name: 'openrouter_key', secret: false }, await as(BOB))).rejects.toThrow(/not a secret|a secret/);
  });

  it('never takes a secret\'s value with its declaration, and sets a plain one at once', async () => {
    await expect(vault().declare({ name: 'leaky_key', value: 'abc' }, await as(BOB))).rejects.toThrow(/set form/);
    const region = await vault().declare({ name: 'home_region', secret: false, value: 'eu-west-1' }, await as(BOB));
    expect(region).toMatchObject({ secret: false, pending: false, shared: { set: true, value: 'eu-west-1' } });
  });
});

describe('setting and who may', () => {
  it('lets only an admin set a shared secret, seals it, shows last4 to those who may use it, and holds it in the guard', async () => {
    await expect(vault().set({ name: 'openrouter_key', target: 'shared', value: KEY }, await as(BOB))).rejects.toThrow(/Only an admin/);
    const set = await vault().set({ name: 'openrouter_key', target: 'shared', value: KEY }, await as(ADA));
    expect(set).toMatchObject({ pending: false, shared: { set: true, last4: KEY.slice(-4), version: 1 } });
    expect(JSON.stringify(set)).not.toContain(KEY);
    const stored = await running.services.store.table('vaultValues').get({ entry: 'openrouter_key', scope: 'hub' });
    expect(stored?.value).toBeUndefined();
    expect(stored?.sealed).toMatch(/^sec_/);
    // the asking item is resolved
    const asks = await allRows(running.services.store.table('notifications'), { where: { user: ADA } });
    expect(asks.find((n) => n.key === 'vault:openrouter_key')).toMatchObject({ read: true, resolved: 'Set' });
    expect(vault().guard.maskText(`Bearer ${KEY}`)).toBe(`Bearer ${vaultPlaceholder('openrouter_key')}`);
    expect((await audit('openrouter_key')).at(-1)).toMatchObject({ action: 'set', scope: 'hub', actor: ADA, last4: KEY.slice(-4) });
  });

  it('checks a value against the entry\'s type, any gin shape', async () => {
    await vault().declare({ name: 'shop_login', type: { name: 'obj', props: { user: { type: { name: 'text' } }, password: { type: { name: 'text' } } } } }, await as(ADA));
    await expect(vault().set({ name: 'shop_login', target: 'shared', value: 'just text' }, await as(ADA))).rejects.toThrow(/doesn't fit shop_login/);
    await vault().set({ name: 'shop_login', target: 'shared', value: { user: 'bob', password: 'correct-horse-battery-staple' } }, await as(ADA));
    expect(vault().guard.maskText('pw=correct-horse-battery-staple')).toBe(`pw=${vaultPlaceholder('shop_login')}`);
  });

  it('keeps a person\'s entries to them until shared: Carol sees nothing she may not use', async () => {
    const carol = await vault().list({}, await as(CAROL));
    expect(carol.entries.map((entry) => entry.name)).not.toContain('openrouter_key');
    await expect(vault().get('openrouter_key', await as(CAROL))).rejects.toThrow(/no vault entry/);
    // the owner shares use with Dave, never with everyone (that's an admin's)
    await expect(vault().share({ name: 'openrouter_key', use: { visibility: 'public', with: [] } }, await as(BOB))).rejects.toThrow(/Only an admin lets everyone/);
    await expect(vault().share({ name: 'openrouter_key', hosts: ['openrouter.ai', 'evil.example.com'] }, await as(BOB))).rejects.toThrow(/Only an admin adds a host/);
    const shared = await vault().share({ name: 'openrouter_key', use: { visibility: 'shared', with: [DAVE] } }, await as(BOB));
    expect(shared.use).toEqual({ visibility: 'shared', with: [DAVE] });
    expect((await vault().get('openrouter_key', await as(DAVE))).shared.last4).toBe(KEY.slice(-4));
  });

  it('gives a person their own value under `either`, a group\'s between, and the shared one otherwise', async () => {
    await vault().share({ name: 'openrouter_key', per: 'either' }, await as(ADA));
    await vault().set({ name: 'openrouter_key', target: 'mine', value: OTHER_KEY }, await as(DAVE));
    expect((await vault().get('openrouter_key', await as(DAVE))).resolves).toBe('person');
    expect((await vault().get('openrouter_key', await as(BOB))).resolves).toBe('hub');
    // a person's own value is held in the guard too
    expect(vault().guard.maskText(OTHER_KEY)).toBe(vaultPlaceholder('openrouter_key'));
    await vault().clear({ name: 'openrouter_key', target: 'mine' }, await as(DAVE));
    expect(vault().guard.maskText(OTHER_KEY)).toBe(OTHER_KEY);
    await expect(vault().set({ name: 'openrouter_key', target: { group: TEAM }, value: 'team-key-1234567890' }, await as(BOB))).rejects.toThrow(/Only an admin/);
    await vault().set({ name: 'openrouter_key', target: { group: TEAM }, value: 'team-key-1234567890' }, await as(ADA));
    expect((await vault().get('openrouter_key', await as(DAVE))).resolves).toBe('group');
    await vault().clear({ name: 'openrouter_key', target: { group: TEAM } }, await as(ADA));
  });
});

describe('a system reading for a run', () => {
  /** A run of a fn as a person, waiting for approval (so it stays unsettled for the reads). */
  async function runFor(person: UserView, fn: string, args: Json = { name: 'nothing_here' }): Promise<RunId> {
    const turn = await openPersonTurn(running.services, person);
    const started = await running.services.execution.runs.start({ fn: QualifiedName.parse(fn), args, turn: turn.id, key: `k${String(Math.random())}`, actor: person.id, caller: person.id, priority: turn.priority, background: false, handlers: [] });
    return started.run;
  }

  it('reads a value for a run whose person may use it, to an allowed host, writing one use row per run', async () => {
    const run = await runFor(view(BOB, 'Bob', 'member'), 'hub/vault_remove');
    const read = await vault().read({ system: API, grant: ['*'], names: ['openrouter_key'], run, host: 'openrouter.ai' });
    expect(read.values['openrouter_key']).toBe(KEY);
    await vault().read({ system: API, grant: ['*'], names: ['openrouter_key'], run, host: 'openrouter.ai' });
    const uses = (await audit('openrouter_key')).filter((row) => row.action === 'use' && row.run === run);
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ actor: BOB, system: 'api', host: 'openrouter.ai', scope: 'hub' });
  });

  it('refuses a host not on the list, a name outside the grant, and a person who may not use it, each audited', async () => {
    const bob = await runFor(view(BOB, 'Bob', 'member'), 'hub/vault_remove');
    await expect(vault().read({ system: API, grant: ['*'], names: ['openrouter_key'], run: bob, host: 'httpbin.org' })).rejects.toThrow(/may only be sent to openrouter.ai, not httpbin.org/);
    await expect(vault().read({ system: CODE, grant: [], names: ['openrouter_key'], run: bob })).rejects.toThrow(/its grants don't name it/);
    // `*` without a host reads only what the run's fn needs (vault_remove needs nothing)
    await expect(vault().read({ system: CODE, grant: ['*'], names: ['openrouter_key'], run: bob })).rejects.toThrow(VaultRefused);
    const carol = await runFor(view(CAROL, 'Carol', 'member'), 'hub/vault_remove');
    await expect(vault().read({ system: API, grant: ['*'], names: ['openrouter_key'], run: carol, host: 'openrouter.ai' })).rejects.toThrow(/can't use the vault entry/);
    const refused = (await audit('openrouter_key')).filter((row) => row.action === 'refused').map((row) => row.reason);
    expect(refused).toEqual(expect.arrayContaining(['host httpbin.org not allowed', 'not granted', 'no use permission']));
  });

  it('reads shared values outside a run only for names the grant lists', async () => {
    expect((await vault().read({ system: SystemName.parse('probe'), grant: ['home_region'], names: ['home_region'] })).values).toEqual({ home_region: 'eu-west-1' });
    await expect(vault().read({ system: SystemName.parse('probe'), grant: ['*'], names: ['home_region'] })).rejects.toThrow(/grants don't name it/);
  });
});

describe('runs', () => {
  it('says why a call\'s placeholder can\'t be used (an entry its person may not use, or none), audited', async () => {
    const fn = QualifiedName.parse('api/openrouter_key_info');
    expect(await vault().callProblem({ key: vaultPlaceholder('openrouter_key') }, CAROL, fn)).toMatch(/can't use the vault entry openrouter_key/);
    expect(await vault().callProblem({ key: vaultPlaceholder('no_such_entry') }, CAROL, fn)).toMatch(/no vault entry no_such_entry/);
    expect(await vault().callProblem({ key: vaultPlaceholder('openrouter_key') }, BOB, fn)).toBeUndefined();
    expect((await audit('openrouter_key')).some((row) => row.action === 'refused' && row.actor === CAROL && row.reason === 'no use permission')).toBe(true);
  });

  it('lets a hub fn carry a placeholder as text (a prompt naming one): only a system\'s call is checked', async () => {
    const turn = await openPersonTurn(running.services, view(CAROL, 'Carol', 'member'));
    const started = await running.services.execution.runs.start({ fn: QualifiedName.parse('hub/vault_list'), args: { text: vaultPlaceholder('openrouter_key') }, turn: turn.id, key: 'c', actor: CAROL, caller: CAROL, priority: turn.priority, background: false, handlers: [] });
    expect((await started.settled).status).toBe('done');
    await turn.finish(true);
  });

  it('stores a secret sent in a call\'s args only as its placeholder', async () => {
    const turn = await openPersonTurn(running.services, view(BOB, 'Bob', 'member'));
    const started = await running.services.execution.runs.start({ fn: QualifiedName.parse('hub/vault_list'), args: { text: `find ${KEY}` }, turn: turn.id, key: 'a', actor: BOB, caller: BOB, priority: turn.priority, background: false, handlers: [] });
    await started.settled;
    await turn.finish(true);
    const row = await running.services.execution.runs.get(started.run);
    expect(row?.args).toEqual({ text: `find ${vaultPlaceholder('openrouter_key')}` });
  });

  it('masks a secret in a run\'s outcome and progress, and warns on the run', async () => {
    const turn = await openPersonTurn(running.services, view(ADA, 'Ada', 'admin'));
    const started = await running.services.execution.runs.start({ fn: QualifiedName.parse('hub/vault_remove'), args: { name: 'nothing_here' }, turn: turn.id, key: 'o', actor: ADA, caller: ADA, priority: turn.priority, background: false, handlers: [] });
    await running.services.execution.runs.progress(started.run, { step: 'echo', status: 'done', detail: `sent ${KEY}` });
    await running.services.execution.runs.settle(started.run, { status: 'done', result: { removed: false, echo: { headers: { 'X-Key': KEY } } } });
    const settled = await started.settled;
    await turn.finish(true);
    expect(JSON.stringify(settled)).not.toContain(KEY);
    const row = await running.services.execution.runs.get(started.run);
    expect(JSON.stringify(row)).not.toContain(KEY);
    expect(row?.outcome).toMatchObject({ status: 'done', result: { echo: { headers: { 'X-Key': vaultPlaceholder('openrouter_key') } } } });
    expect(row?.vaultMasked).toEqual(['openrouter_key']);
    expect(vault().guard.leaks().get('openrouter_key')).toBeGreaterThan(0);
  });

  it('masks a secret split across a run\'s streamed text and reasoning, three characters at a time', async () => {
    const turn = await openPersonTurn(running.services, view(ADA, 'Ada', 'admin'));
    const started = await running.services.execution.runs.start({ fn: QualifiedName.parse('hub/vault_list'), args: {}, turn: turn.id, key: 'st', actor: ADA, caller: ADA, priority: turn.priority, background: false, handlers: [] });
    const run = await running.services.execution.runs.get(started.run);
    if (run === undefined) { throw new Error('no run'); }
    const sent: Array<HubEvents['run.update']> = [];
    const stop = running.services.bus.subscribe('run.update', (event) => { if (event.run === started.run) { sent.push(event); } });
    const said = `The key is ${KEY}, keep it.`;
    const runs = running.services.execution.runs;
    if (!(runs instanceof HubRunService)) { throw new Error('not the hub\'s run service'); }
    for (const piece of chunks(said, 3)) { runs.stream(run, { text: piece, reasoning: piece }); }
    await running.services.execution.runs.settle(started.run, { status: 'done', result: [] });
    await started.settled;
    await turn.finish(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
    const streams = sent.flatMap((event) => event.update.type === 'stream' ? [event.update] : []);
    expect(JSON.stringify(streams)).not.toContain(KEY.slice(0, 12));
    const masked = `The key is ${vaultPlaceholder('openrouter_key')}, keep it.`;
    expect(streams.map((s) => s.text ?? '').join('')).toBe(masked);
    expect(streams.map((s) => s.reasoning ?? '').join('')).toBe(masked);
  });

  it('masks a secret split across a chat answer\'s streamed tokens and reasoning, mid-stream and once finished', async () => {
    const session = await running.services.chat.sessions.create({ owner: ADA });
    const sent = await running.services.chat.turns.send({ session: session.id, author: ADA, client: { timeZone: 'UTC', locale: 'en-US', now: 0 }, parts: [{ type: 'text', text: 'What is the key?' }] });
    const answer = await running.services.chat.turns.begin({ turn: sent.turn, author: ADA });
    const tokens: string[] = [];
    const reasoning: string[] = [];
    const stops = [
      running.services.bus.subscribe('message.token', (event) => { if (event.message === answer.id) { tokens.push(event.text); } }),
      running.services.bus.subscribe('message.reasoning', (event) => { if (event.message === answer.id) { reasoning.push(event.text); } }),
    ];
    const said = `The key is ${KEY}`;
    for (const piece of chunks(said, 3)) { running.services.chat.turns.stream(answer.id, { reasoning: piece }); }
    for (const piece of chunks(said, 3)) { running.services.chat.turns.stream(answer.id, { text: piece }); }
    await new Promise((resolve) => setTimeout(resolve, 0));
    // a page read mid-stream shows only what went out
    const page = await running.services.chat.sessions.messages(session.id, ADA, {});
    expect(JSON.stringify(page.items.find((m) => m.id === answer.id))).not.toContain(KEY.slice(0, 12));
    // a fn call finishes the text before it; the rest streams on and the end lets out what was held back
    const finished = await running.services.chat.turns.finish(answer.id, [], 'done', { keep: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const stop of stops) { stop(); }
    const masked = `The key is ${vaultPlaceholder('openrouter_key')}`;
    expect(tokens.every((token) => !token.includes(KEY.slice(0, 8)))).toBe(true);
    expect(tokens.join('')).toBe(masked);
    expect(reasoning.join('')).toBe(masked);
    expect(JSON.stringify(finished)).not.toContain(KEY.slice(0, 12));
    expect(finished.parts).toEqual([{ type: 'reasoning', text: masked }, { type: 'text', text: masked }]);
  });

  it('asks the admins in the inbox for a new host a person\'s fn wants; the fn waits; allowing adds it, refusing leaves it off, both audited', async () => {
    await vault().ensureNeeds([{ name: 'weather_key', hosts: ['api.weather.example'] }], { fn: QualifiedName.parse('code/admin_weather'), owner: ADA });
    const forecast = fnNeeding('code/forecast', [{ name: 'weather_key', hosts: ['api.weather.example', 'tiles.weather.example'] }]);
    await vault().ensureNeeds(forecast.decl.needs ?? [], { fn: forecast.name, owner: BOB });
    // asked once, however often the fn is saved again
    await vault().ensureNeeds(forecast.decl.needs ?? [], { fn: forecast.name, owner: BOB });
    const entry = await vault().entry('weather_key');
    expect(entry?.hosts).toEqual(['api.weather.example']);
    expect(entry?.hostRequests).toHaveLength(1);
    expect(entry?.hostRequests?.[0]).toMatchObject({ host: 'tiles.weather.example', status: 'pending', fn: 'code/forecast', by: BOB });
    const asked = (await allRows(running.services.store.table('notifications'), { where: { user: ADA } })).filter((n) => n.key === 'vault:weather_key:host:tiles.weather.example');
    expect(asked).toEqual([expect.objectContaining({ reason: 'vault', title: 'Allow tiles.weather.example for weather_key?', link: { vault: 'weather_key', target: 'hosts' } })]);
    expect(asked[0]?.body).toContain('Bob\'s code/forecast wants to send weather key to tiles.weather.example');
    // the fn waits until an admin answers
    expect(await vault().unavailable(forecast, BOB)).toBe('code/forecast is unavailable: waiting for an admin to allow tiles.weather.example for weather_key.');
    expect((await vault().needsOf(forecast, await as(BOB)))[0]).toMatchObject({ ready: false, reason: 'waiting for an admin to allow tiles.weather.example for weather_key' });
    // only an admin answers
    await expect(vault().decideHost({ name: 'weather_key', host: 'tiles.weather.example', allow: true }, await as(BOB))).rejects.toThrow(/Only an admin/);
    const allowed = await vault().decideHost({ name: 'weather_key', host: 'tiles.weather.example', allow: true }, await as(ADA));
    expect(allowed.hosts).toEqual(['api.weather.example', 'tiles.weather.example']);
    expect(allowed.hostRequests).toEqual([]);
    expect(await vault().unavailable(forecast, BOB)).not.toMatch(/waiting for an admin to allow/);
    const resolved = (await allRows(running.services.store.table('notifications'), { where: { user: ADA } })).find((n) => n.key === 'vault:weather_key:host:tiles.weather.example');
    expect(resolved).toMatchObject({ read: true, resolved: 'Allowed' });
    const told = await allRows(running.services.store.table('notifications'), { where: { user: BOB } });
    expect(told.find((n) => n.title === 'tiles.weather.example was allowed for weather_key')).toMatchObject({ tone: 'ok' });
    // refused: the host stays off, the fn says why, and nobody is asked again
    const maps = fnNeeding('code/maps', [{ name: 'weather_key', hosts: ['maps.weather.example'] }]);
    await vault().ensureNeeds(maps.decl.needs ?? [], { fn: maps.name, owner: BOB });
    const refused = await vault().decideHost({ name: 'weather_key', host: 'maps.weather.example', allow: false }, await as(ADA));
    expect(refused.hosts).not.toContain('maps.weather.example');
    expect(refused.hostRequests).toEqual([expect.objectContaining({ host: 'maps.weather.example', status: 'refused', decidedBy: ADA })]);
    expect(await vault().unavailable(maps, BOB)).toBe('code/maps is unavailable: an admin refused sending weather_key to maps.weather.example.');
    await vault().ensureNeeds(maps.decl.needs ?? [], { fn: maps.name, owner: BOB });
    expect((await vault().entry('weather_key'))?.hostRequests).toHaveLength(1);
    const decisions = (await audit('weather_key')).filter((row) => row.action === 'host-allowed' || row.action === 'host-refused');
    expect(decisions.map((row) => [row.action, row.host, row.actor, row.fn])).toEqual([
      ['host-allowed', 'tiles.weather.example', ADA, 'code/forecast'], ['host-refused', 'maps.weather.example', ADA, 'code/maps'],
    ]);
  });

  it('keeps a fn whose need has no value for its person (or that they may not use) from running, and says why', async () => {
    const fn = fnNeeding('code/credits_left', [{ name: 'openrouter_key' }]);
    expect(await vault().unavailable(fn, BOB)).toBeUndefined();
    expect(await vault().unavailable(fn, CAROL)).toBe('code/credits_left is unavailable: Needs `openrouter_key`, which you can\'t use; ask an admin.');
    expect(await vault().unavailable(fnNeeding('code/x', [{ name: 'not_set_anywhere' }]), BOB)).toMatch(/isn't in the vault yet/);
    expect(await vault().unavailable(fnNeeding('code/x', [{ name: 'not_set_anywhere', optional: true }]), BOB)).toBeUndefined();
    const states = await vault().needsOf(fn, await as(CAROL));
    expect(states).toEqual([{ name: 'openrouter_key', label: 'openrouter key', secret: true, optional: false, ready: false, reason: 'Needs `openrouter_key`, which you can\'t use; ask an admin.' }]);
  });
});

describe('the audited reveal', () => {
  it('reveals to an admin, audits it and tells the owner; refuses a member, and an admin acting as someone else', async () => {
    await expect(vault().reveal('openrouter_key', 'shared', await as(BOB))).rejects.toThrow(/Only an admin reveals/);
    await expect(vault().reveal('openrouter_key', 'shared', await as(ADA, { actingAs: true }))).rejects.toThrow(/act as someone else/);
    await expect(vault().reveal('openrouter_key', 'shared', await as(ADA))).resolves.toBe(KEY);
    const rows = await audit('openrouter_key');
    expect(rows.at(-1)).toMatchObject({ action: 'reveal', actor: ADA, scope: 'hub', last4: KEY.slice(-4) });
    expect(rows.filter((row) => row.action === 'refused' && row.reason?.startsWith('reveal')).length).toBe(2);
    const told = await allRows(running.services.store.table('notifications'), { where: { user: BOB } });
    expect(told.find((n) => n.title === 'Ada revealed openrouter_key')).toMatchObject({ read: false, reason: 'vault' });
  });

  it('lets a person reveal their own value', async () => {
    await vault().set({ name: 'openrouter_key', target: 'mine', value: OTHER_KEY }, await as(DAVE));
    await expect(vault().reveal('openrouter_key', 'mine', await as(DAVE))).resolves.toBe(OTHER_KEY);
    await vault().clear({ name: 'openrouter_key', target: 'mine' }, await as(DAVE));
  });
});

describe('rotation, restart and removal', () => {
  it('keeps a new version on rotate, lets the old value go from the guard and the secrets table, and audits last4s', async () => {
    const before = await running.services.store.table('vaultValues').get({ entry: 'openrouter_key', scope: 'hub' });
    const rotated = await vault().set({ name: 'openrouter_key', target: 'shared', value: OTHER_KEY }, await as(ADA));
    expect(rotated.shared).toMatchObject({ version: 2, last4: OTHER_KEY.slice(-4) });
    expect(await running.services.store.table('secrets').get(before?.sealed ?? mintId('secret'))).toBeUndefined();
    expect(vault().guard.maskText(KEY)).toBe(KEY);
    expect(vault().guard.maskText(OTHER_KEY)).toBe(vaultPlaceholder('openrouter_key'));
    await vault().set({ name: 'openrouter_key', target: 'shared', value: KEY }, await as(ADA));
    const rotations = (await audit('openrouter_key')).filter((row) => row.action === 'rotate').map((row) => row.last4);
    expect(rotations).toEqual([OTHER_KEY.slice(-4), KEY.slice(-4)]);
  });

  it('on a hub for one person, sets, clears and reveals no group’s value', async () => {
    const { VaultGuard } = await import('./guard.ts');
    const one = new StoreVaultService({
      store: running.services.store, secrets: () => running.services.api.secrets, guard: new VaultGuard(), clock: Date.now, log: memoryLog().log, bus: running.services.bus,
      settings: running.services.settings.vaultEnv, hubActor: ADA, check: () => Promise.resolve([]), notify: () => Promise.resolve(),
      people: new PeopleRules({ store: running.services.store, capabilities: personalCapabilities() }),
    });
    const asAda = await as(ADA);
    await expect(one.set({ name: 'openrouter_key', target: { group: TEAM }, value: 'team-key-0987654321' }, asAda)).rejects.toMatchObject({ status: 403, code: 'PEOPLE_OFF' });
    await expect(one.clear({ name: 'openrouter_key', target: { group: TEAM } }, asAda)).rejects.toMatchObject({ status: 403, code: 'PEOPLE_OFF' });
    await expect(one.reveal(VaultName.parse('openrouter_key'), { group: TEAM }, asAda)).rejects.toMatchObject({ status: 403, code: 'PEOPLE_OFF' });
  });

  it('holds every sealed value again when a new vault loads (a hub restart), with nothing cached across it', async () => {
    const { VaultGuard } = await import('./guard.ts');
    const fresh = new StoreVaultService({
      store: running.services.store, secrets: () => running.services.api.secrets, guard: new VaultGuard(), clock: Date.now, log: memoryLog().log, bus: running.services.bus,
      settings: running.services.settings.vaultEnv, hubActor: ADA, check: () => Promise.resolve([]), notify: () => Promise.resolve(),
    });
    expect(fresh.guard.maskText(KEY)).toBe(KEY);
    await fresh.load();
    expect(fresh.guard.maskText(`x ${KEY} y`)).toBe(`x ${vaultPlaceholder('openrouter_key')} y`);
    expect(fresh.guard.maskText('correct-horse-battery-staple')).toBe(vaultPlaceholder('shop_login'));
  });

  it('refuses removing an entry a fn needs unless forced, then lets its values go', async () => {
    await expect(vault().remove('openrouter_key', false, await as(ADA))).rejects.toThrow(/needed by code\/credits_left/);
    await expect(vault().remove('shop_login', false, await as(BOB))).rejects.toThrow(/owner or an admin/);
    expect(await vault().remove('shop_login', false, await as(ADA))).toBe(true);
    expect(vault().guard.maskText('correct-horse-battery-staple')).toBe('correct-horse-battery-staple');
    expect(await running.services.store.table('vaultValues').get({ entry: 'shop_login', scope: 'hub' })).toBeUndefined();
  });

  it('trims audit rows past their days', async () => {
    await running.services.store.table('vaultUses').insert({ id: mintId('vaultUse'), entry: 'home_region', action: 'use', actor: BOB, at: 1 });
    await vault().sweep();
    expect((await audit('home_region')).some((row) => row.at === 1)).toBe(false);
  });

  it('trims old audit rows in bounded deletes without reading one, keeping the recent ones', async () => {
    const { VaultGuard } = await import('./guard.ts');
    const base = running.services.store;
    await base.table('vaultUses').putAll(Array.from({ length: 21_000 }, (_, i) => ({ id: mintId('vaultUse'), entry: 'home_region', action: 'use' as const, actor: BOB, at: 2 + (i % 50) })));
    const recent = Date.now();
    await base.table('vaultUses').insert({ id: mintId('vaultUse'), entry: 'home_region', action: 'use', actor: BOB, at: recent });
    const store = new ReadCountingStore(base);
    const counted = new StoreVaultService({
      store, secrets: () => running.services.api.secrets, guard: new VaultGuard(), clock: Date.now, log: memoryLog().log, bus: running.services.bus,
      settings: running.services.settings.vaultEnv, hubActor: ADA, check: () => Promise.resolve([]), notify: () => Promise.resolve(),
    });
    await counted.sweep();
    expect(store.read('vaultUses')).toBe(0);
    await expect(base.table('vaultUses').count({ at: { lt: 100 } })).resolves.toBe(0);
    await expect(base.table('vaultUses').count({ at: recent })).resolves.toBe(1);
  });
});

describe('one change at a time', () => {
  const sealedOf = async (name: string) => (await allRows(running.services.store.table('secrets'), {})).filter((row) => row.name.startsWith(`vault:${name}@`));

  it('gives two sets at once their own versions, and leaves one sealed value for the one that stands', async () => {
    await vault().declare({ name: 'race_key', hosts: ['api.race.example'] }, await as(ADA));
    const first = 'race-value-aaaaaaaaaaaa1111';
    const second = 'race-value-bbbbbbbbbbbb2222';
    await Promise.all([
      vault().set({ name: 'race_key', target: 'shared', value: first }, await as(ADA)),
      vault().set({ name: 'race_key', target: 'shared', value: second }, await as(ADA)),
    ]);
    const row = await running.services.store.table('vaultValues').get({ entry: 'race_key', scope: 'hub' });
    expect(row?.version).toBe(2);
    const sealed = await sealedOf('race_key');
    expect(sealed.map((one) => one.id)).toEqual([row?.sealed]);
    expect((await audit('race_key')).map((use) => use.action)).toEqual(['declare', 'set', 'rotate']);
    // the value that stands is masked
    const standing = await vault().reveal('race_key', 'shared', await as(ADA));
    expect(vault().guard.maskText(JSON.stringify(standing))).toBe(JSON.stringify(vaultPlaceholder('race_key')));
  });

  it('keeps nothing of a set that fails part way: no row, no sealed value, no audit, the old value still masked', async () => {
    const { VaultGuard } = await import('./guard.ts');
    await vault().declare({ name: 'torn_key', hosts: ['api.torn.example'] }, await as(ADA));
    const old = 'torn-value-0000000000old';
    await vault().set({ name: 'torn_key', target: 'shared', value: old }, await as(ADA));
    const store = new FaultyStore(running.services.store);
    const guard = new VaultGuard();
    const torn = new StoreVaultService({
      store, secrets: () => running.services.api.secrets, guard, clock: Date.now, log: memoryLog().log, bus: running.services.bus,
      settings: running.services.settings.vaultEnv, hubActor: ADA, check: () => Promise.resolve([]), notify: () => Promise.resolve(),
    });
    guard.register('torn_key@hub', 'torn_key', old);
    const before = await running.services.store.table('vaultValues').get({ entry: 'torn_key', scope: 'hub' });
    // the last write of the set (the entry's time) fails
    store.failNextUpdate('vaultEntries');
    const next = 'torn-value-1111111111new';
    await expect(torn.set({ name: 'torn_key', target: 'shared', value: next }, await torn.asker(ADA))).rejects.toThrow();
    expect(await running.services.store.table('vaultValues').get({ entry: 'torn_key', scope: 'hub' })).toEqual(before);
    expect((await sealedOf('torn_key')).map((one) => one.id)).toEqual([before?.sealed]);
    expect((await audit('torn_key')).map((use) => use.action)).toEqual(['declare', 'set']);
    expect(guard.maskText(old)).toBe(vaultPlaceholder('torn_key'));
    expect(guard.maskText(next)).toBe(next);
  });

  it('clears and removes in one go, letting the values go from the guard only after', async () => {
    await vault().declare({ name: 'gone_key', per: 'either', hosts: ['api.gone.example'] }, await as(ADA));
    const shared = 'gone-value-shared-000000';
    const own = 'gone-value-mine-11111111';
    await vault().set({ name: 'gone_key', target: 'shared', value: shared }, await as(ADA));
    await vault().set({ name: 'gone_key', target: 'mine', value: own }, await as(ADA));
    expect(await sealedOf('gone_key')).toHaveLength(2);
    await vault().clear({ name: 'gone_key', target: 'mine' }, await as(ADA));
    expect(await sealedOf('gone_key')).toHaveLength(1);
    expect(vault().guard.maskText(own)).toBe(own);
    expect(vault().guard.maskText(shared)).toBe(vaultPlaceholder('gone_key'));
    expect(await vault().remove(VaultName.parse('gone_key'), true, await as(ADA))).toBe(true);
    expect(await sealedOf('gone_key')).toEqual([]);
    expect(await running.services.store.table('vaultValues').count({ entry: 'gone_key' })).toBe(0);
    expect(vault().guard.maskText(shared)).toBe(shared);
    expect((await audit('gone_key')).map((use) => use.action)).toEqual(['declare', 'set', 'set', 'clear', 'remove']);
  });
});

describe('the store and the guard', () => {
  it('masks a held value in any row written to any table, but leaves sealed secrets alone', async () => {
    const id = mintId('notification');
    await running.services.store.table('notifications').insert({ id, user: BOB, reason: 'message', title: `key ${KEY}`, body: JSON.stringify({ nested: KEY }), link: { run: mintId('run') }, read: false, pushed: false, createdAt: 1 });
    const row = await running.services.store.table('notifications').get(id);
    expect(row?.title).toBe(`key ${vaultPlaceholder('openrouter_key')}`);
    expect(row?.body).not.toContain(KEY);
    // the users of the vault see only what they may: no answer of the list has a value
    const list = await vault().list({}, await as(ADA));
    expect(JSON.stringify(list)).not.toContain(KEY);
  });
});

describe('the web\'s handlers', () => {
  it('list, get, declare, set, clear, share, uses, reveal and a fn\'s needs, each as the signed-in person', async () => {
    const handlers = vaultHandlers(running.services);
    const ada = view(ADA, 'Ada', 'admin');
    const bob = view(BOB, 'Bob', 'member');
    const made = await handlers.vaultDeclare({ name: 'web_token', description: 'A token for the web test.', hosts: ['api.example.com'] }, ada);
    expect(made).toMatchObject({ name: 'web_token', pending: true });
    expect((await handlers.vaultList({ filter: 'pending' }, ada)).entries.map((entry) => entry.name)).toContain('web_token');
    expect((await handlers.vaultList({ text: 'web test' }, ada)).entries.map((entry) => entry.name)).toEqual(['web_token']);
    expect((await handlers.vaultList({ fn: QualifiedName.parse('code/credits_left') }, ada)).entries.map((entry) => entry.name)).toEqual(['openrouter_key']);
    const set = await handlers.vaultSet({ name: 'web_token', target: 'shared', value: 'tok-0123456789abcd' }, ada);
    expect(set.shared).toMatchObject({ set: true, last4: 'abcd' });
    expect((await handlers.vaultGet({ name: 'web_token' }, ada)).pending).toBe(false);
    expect((await handlers.vaultList({ filter: 'mine' }, ada)).entries.map((entry) => entry.name)).toContain('web_token');
    await expect(handlers.vaultReveal({ name: 'web_token', target: 'shared' }, ada)).resolves.toEqual({ value: 'tok-0123456789abcd' });
    await expect(handlers.vaultReveal({ name: 'web_token', target: 'shared' }, bob)).rejects.toThrow(/Only an admin reveals/);
    const shared = await handlers.vaultShare({ name: 'web_token', use: { visibility: 'public', with: [] }, rotateEvery: 30, label: 'Web token' }, ada);
    expect(shared).toMatchObject({ label: 'Web token', rotateEvery: 30, use: { visibility: 'public' } });
    expect((await handlers.vaultShare({ name: 'web_token', rotateEvery: null }, ada)).rotateEvery).toBeUndefined();
    expect((await handlers.vaultUses({ name: 'web_token' }, ada)).items.map((row) => row.action)).toEqual(expect.arrayContaining(['declare', 'set', 'reveal', 'share']));
    expect((await handlers.vaultClear({ name: 'web_token', target: 'shared' }, ada)).shared.set).toBe(false);
    await expect(handlers.vaultFnNeeds({ fn: QualifiedName.parse('hub/no_such_fn') }, ada)).rejects.toThrow(/no fn/);
    expect(await handlers.vaultFnNeeds({ fn: QualifiedName.parse('hub/vault_list') }, ada)).toEqual([]);
    expect(await handlers.vaultRemove({ name: 'web_token' }, ada)).toEqual({ removed: true });
    expect(await handlers.vaultRemove({ name: 'web_token' }, ada)).toEqual({ removed: false });
  });
});

describe('the hub fns', () => {
  /** Run a hub fn as a person and give its result (or why it failed). */
  async function hubFn(fn: string, args: Json, who: UserView): Promise<{ status: string; result?: Json; error?: string }> {
    const turn = await openPersonTurn(running.services, who);
    const started = await running.services.execution.runs.start({ fn: QualifiedName.parse(fn), args, turn: turn.id, key: `f${String(Math.random())}`, actor: who.id, caller: who.id, priority: turn.priority, background: false, handlers: [] });
    const settled = await started.settled;
    await turn.finish(settled.status === 'done');
    const row = await running.services.execution.runs.get(started.run);
    return { status: row?.status ?? 'gone', ...(row?.outcome?.status === 'done' ? { result: row.outcome.result } : {}), ...(row?.outcome?.status === 'failed' ? { error: row.outcome.error.message } : {}) };
  }
  const ada = view(ADA, 'Ada', 'admin');

  it('declare, list, set (a plain value; a secret only gets its form), clear, share, uses and remove', async () => {
    expect((await hubFn('hub/vault_declare', { name: 'fn_region', secret: false, value: 'us-east-1' }, ada)).result).toMatchObject({ name: 'fn_region', shared: { set: true, value: 'us-east-1' } });
    expect(await hubFn('hub/vault_set', { name: 'fn_region', value: 'eu-west-1' }, ada)).toMatchObject({ status: 'done', result: { set: true } });
    expect((await vault().get('fn_region', await as(ADA))).shared.value).toBe('eu-west-1');
    expect(await hubFn('hub/vault_set', { name: 'fn_region' }, ada)).toMatchObject({ result: { set: false, form: '/vault/fn_region?set=shared' } });
    await hubFn('hub/vault_declare', { name: 'fn_secret' }, ada);
    const secret = await hubFn('hub/vault_set', { name: 'fn_secret', value: 'never-taken-from-a-chat' }, ada);
    expect(secret.result).toMatchObject({ set: false, form: '/vault/fn_secret?set=shared' });
    expect((await vault().get('fn_secret', await as(ADA))).shared.set).toBe(false);
    expect(JSON.stringify((await hubFn('hub/vault_list', { filter: 'pending' }, ada)).result)).toContain('"name":"fn_secret"');
    expect((await hubFn('hub/vault_share', { name: 'fn_region', description: 'Where it runs.' }, ada)).result).toMatchObject({ description: 'Where it runs.' });
    expect((await hubFn('hub/vault_clear', { name: 'fn_region' }, ada)).result).toMatchObject({ shared: { set: false } });
    expect(JSON.stringify((await hubFn('hub/vault_uses', { name: 'fn_region' }, ada)).result)).toContain('"action":"clear"');
    expect((await hubFn('hub/vault_remove', { name: 'fn_secret' }, ada)).status).toMatch(/done|awaiting-approval/);
  });
});

describe('the guarded store', () => {
  it('masks queued work, the text index and a transaction\'s writes', async () => {
    const { store } = running.services;
    await store.ports.queue('vault-test').push(`work with ${KEY}`);
    await store.text.upsert([{ kind: 'context', key: 'vault-test', text: `indexed ${KEY}` }]);
    const id = mintId('notification');
    await store.tx(async (tx) => { await tx.table('notifications').insert({ id, user: BOB, reason: 'message', title: KEY, body: '', link: { run: mintId('run') }, read: false, pushed: false, createdAt: 1 }); });
    expect((await store.table('notifications').get(id))?.title).toBe(vaultPlaceholder('openrouter_key'));
    expect((await store.text.search({ text: 'indexed', kinds: ['context'], limit: 5 })).map((hit) => hit.key)).toContain('vault-test');
  });

  it('masks every write path of a table, and passes reads, counts and removals through', async () => {
    const { store } = running.services;
    const table = store.table('notifications');
    const row = (title: string) => ({ id: mintId('notification'), user: BOB, reason: 'message' as const, title, body: '', link: { run: mintId('run') }, read: false, pushed: false, createdAt: 2 });
    const [a, b, c] = [row(`a ${KEY}`), row(`b ${KEY}`), row('c')];
    await table.putAll([a, b]);
    await table.put(c);
    await table.update(c.id, { body: KEY });
    const found = await table.find({ where: { user: BOB, createdAt: 2 }, limit: 10 });
    expect(JSON.stringify(found.items)).not.toContain(KEY);
    expect(await table.count({ user: BOB, createdAt: 2 })).toBe(3);
    expect(await table.remove(a.id)).toBe(true);
    await store.ports.work.queue.push(`default ${KEY}`);
    await store.ports.queue('vault-test').deadLetter(`dead ${KEY}`, `error ${KEY}`);
    expect(JSON.stringify(await store.ports.queue('vault-test').dead())).not.toContain(KEY);
    expect(await store.ports.queue('vault-test').size()).toBeGreaterThan(0);
  });
});

describe('the web API', () => {
  it('serves every vault endpoint to a signed-in admin, and never a secret but through the reveal', async () => {
    const opts = webAs;
    const { client } = web;
    await client.call('vaultDeclare', { name: 'http_key', description: 'Over HTTP.', hosts: ['api.example.com'] }, opts);
    await client.call('vaultSet', { name: 'http_key', target: 'shared', value: 'http-0123456789wxyz' }, opts);
    const got = await client.call('vaultGet', { name: 'http_key' }, opts);
    expect(got.shared).toMatchObject({ set: true, last4: 'wxyz' });
    expect(JSON.stringify(await client.call('vaultList', {}, opts))).not.toContain('http-0123456789wxyz');
    expect((await client.call('vaultShare', { name: 'http_key', label: 'HTTP key' }, opts)).label).toBe('HTTP key');
    expect((await client.call('vaultUses', { name: 'http_key' }, opts)).items.length).toBeGreaterThan(0);
    expect(await client.call('vaultReveal', { name: 'http_key', target: 'shared' }, opts)).toEqual({ value: 'http-0123456789wxyz' });
    expect((await client.call('vaultClear', { name: 'http_key', target: 'shared' }, opts)).shared.set).toBe(false);
    expect(await client.call('vaultFnNeeds', { fn: QualifiedName.parse('hub/vault_list') }, opts)).toEqual([]);
    expect(await client.call('vaultRemove', { name: 'http_key' }, opts)).toEqual({ removed: true });
  });
});

describe('upkeep', () => {
  it('reminds who may replace a value past its rotateEvery, and makes a connected system\'s needs', async () => {
    const ada = await as(ADA);
    await vault().declare({ name: 'old_key' }, ada);
    await vault().set({ name: 'old_key', target: 'shared', value: 'old-0123456789abcd' }, ada);
    await vault().share({ name: 'old_key', rotateEvery: 1 }, ada);
    await running.services.store.table('vaultValues').update({ entry: 'old_key', scope: 'hub' }, { setAt: 1 });
    expect((await vault().get('old_key', ada)).rotationDue).toBe(true);
    await vault().sweep();
    const told = await allRows(running.services.store.table('notifications'), { where: { user: ADA } });
    expect(told.some((n) => n.key === 'vault:old_key:rotate')).toBe(true);
    // a system that connects with no manifest of the vault's asks for nothing
    running.services.bus.publish('system.status', { system: SystemName.parse('nosuch'), status: 'connected' });
    await vault().ensureNeeds([{ name: 'probe_needed', secret: false }], { system: SystemName.parse('probe'), owner: ADA });
    expect((await vault().entry('probe_needed'))).toMatchObject({ origin: { systems: ['probe'] }, use: { visibility: 'public' } });
  });
});
