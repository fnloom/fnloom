/**
 * One sign-in for the connect page and the sources: sources that signed in on their own before (a sign-in row of the
 * kind's system) are pointed at the owner's connect-page account for the same email and provider at start, when that
 * account is connected and covers the kind's scopes. Anything else (no such account, another email, another owner,
 * an account without Drive, a source with no sign-in or one already on an account) keeps working as it was. A source's
 * own sign-in no source names any more is folded into that account (removed) when the account covers the kind; one a
 * source still names is never deleted. Running it again changes nothing.
 */
import {
  ActorId, ConnectionId, ContextSourceRecord, DEFAULT_SOURCE_RULES, IDS, missingGrantedScopes, SecretId, SystemName, type ConnectDecl, type Manifest, type SystemRecord, type UserConnection,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { connectionsEnv } from '../connections/env.ts';
import { StoreConnectionService } from '../connections/service.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const DRIVE = SystemName.parse('drive-files');
const CAL = SystemName.parse('cal');
const DRIVE_ALL = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_PICKED = 'https://www.googleapis.com/auth/drive.file';
const CAL_EVENTS = 'https://www.googleapis.com/auth/calendar.events';

/** A store with a Drive source system and a calendar on the connect page, and the connection service over them. */
async function world() {
  const store = await testStore();
  const driveManifest: Manifest = {
    ...testManifest(DRIVE),
    sources: { 'google-drive': { label: 'Drive', about: 'A folder.', schedules: ['manual'], connect: { provider: 'google', scopes: [DRIVE_ALL], fnloomScopes: [DRIVE_PICKED] } } },
  };
  const calDecl: ConnectDecl = { title: 'Calendar', description: 'Yours.', how: { flow: 'provider', provider: 'google', scopes: [CAL_EVENTS] }, settings: { name: 'object', props: {} }, fns: {} };
  const catalog = {
    manifest: (name: SystemName) => Promise.resolve(name === DRIVE ? driveManifest : name === CAL ? testManifest(CAL, { connect: calDecl }) : undefined),
    check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined),
  };
  for (const name of [DRIVE, CAL]) {
    const row: SystemRecord = { name, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
    await store.table('systems').insert(row);
  }
  const log = memoryLog();
  const service = new StoreConnectionService({
    store, catalog, secrets: new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 1 }), bus: new RecordingBus(), log: log.log, clock: () => 1_000,
    settings: connectionsEnv.parse(), hubUrl: 'http://127.0.0.1:4310', link: { connection: () => undefined },
  });
  /** A provider sign-in row as the hub keeps it (the tokens aren't read here). */
  const connection = async (id: string, fields: Partial<UserConnection> & Pick<UserConnection, 'system'>): Promise<ConnectionId> => {
    const row: UserConnection = {
      id: ConnectionId.parse(id), provider: 'google', owner: ADA, status: 'connected', via: 'connect', settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: 1, updatedAt: 1, ...fields,
    };
    await store.table('connections').insert(row);
    return row.id;
  };
  /** A Drive source of Ada's (or another owner's) on a sign-in. */
  const source = async (id: string, connection: string | undefined, owner = ADA): Promise<ContextSourceRecord> => {
    const record = ContextSourceRecord.parse({
      id: IDS.contextSource.parse(id), name: id, group: 'shared', owner, kind: 'google-drive', ...(connection === undefined ? {} : { connection }),
      rules: DEFAULT_SOURCE_RULES, decide: { by: 'none', logic: '', llmBatch: 256 }, createdBy: owner, createdAt: 1, updatedAt: 1,
    });
    await store.table('contextSources').put(record);
    return record;
  };
  const linked = async (id: string): Promise<string | undefined> => (await store.table('contextSources').get(IDS.contextSource.parse(id)))?.connection;
  return { store, service, connection, source, linked };
}

describe('what an account lacks for a source kind', () => {
  it('compares by the last part, lets a Google scope cover its narrower ones, and reads the way it was made', () => {
    const sharepoint = { provider: 'microsoft' as const, scopes: ['offline_access', 'User.Read', 'Files.Read.All', 'Sites.Read.All'] };
    expect(missingGrantedScopes(sharepoint, { via: 'own', scopes: ['https://graph.microsoft.com/files.read.all', 'User.Read', 'openid'] })).toEqual(['Sites.Read.All']);
    // Files.Read is narrower than Files.Read.All: never taken to cover it
    expect(missingGrantedScopes(sharepoint, { via: 'own', scopes: ['Files.Read', 'Sites.Read.All', 'User.Read'] })).toEqual(['Files.Read.All']);
    const drive = { provider: 'google' as const, scopes: [DRIVE_ALL], fnloomScopes: [DRIVE_PICKED] };
    expect(missingGrantedScopes(drive, { via: 'own', scopes: ['https://www.googleapis.com/auth/drive'] })).toEqual([]);
    expect(missingGrantedScopes(drive, { via: 'own', scopes: [DRIVE_PICKED] })).toEqual([DRIVE_ALL]);
    expect(missingGrantedScopes(drive, { via: 'connect', scopes: [DRIVE_PICKED] })).toEqual([]);
    // a pasted token, or a row from before scopes were kept: nothing to say
    expect(missingGrantedScopes(drive, { via: 'own', scopes: [] })).toEqual([]);
    expect(missingGrantedScopes(drive, {})).toEqual([]);
  });
});

describe('sources that signed in on their own, moved to the connect page\'s account', () => {
  it('links a source to the calendar account for the same email when it covers Drive, and leaves everything else as it was', async () => {
    const w = await world();
    // the calendar's accounts: work (covers Drive through fnloom.com, its default), home (calendar only)
    const work = await w.connection('cnx_cal_work', { system: CAL, account: { label: 'ada@work.example' }, scopes: ['openid', CAL_EVENTS, DRIVE_PICKED], isDefault: true });
    await w.connection('cnx_cal_home', { system: CAL, account: { label: 'ada@home.example' }, scopes: ['openid', CAL_EVENTS] });
    // the sources' own sign-ins: work (the same email, in other case), home, an account the calendar doesn't have, one Google couldn't name
    const ownWork = await w.connection('cnx_src_work', { system: DRIVE, account: { label: 'Ada@Work.example' }, scopes: [DRIVE_PICKED] });
    const ownHome = await w.connection('cnx_src_home', { system: DRIVE, account: { label: 'ada@home.example' }, scopes: [DRIVE_PICKED] });
    const ownOther = await w.connection('cnx_src_other', { system: DRIVE, account: { label: 'ada@other.example' }, scopes: [DRIVE_PICKED] });
    const ownUnnamed = await w.connection('cnx_src_unnamed', { system: DRIVE, account: { label: 'Google' }, scopes: [DRIVE_PICKED] });
    // Ben's sign-in for Ada's work email is his, never Ada's account
    const bens = await w.connection('cnx_src_ben', { system: DRIVE, owner: BEN, account: { label: 'ada@work.example' }, scopes: [DRIVE_PICKED] });
    await w.source('csr_work', ownWork);
    await w.source('csr_home', ownHome);
    await w.source('csr_other', ownOther);
    await w.source('csr_unnamed', ownUnnamed);
    await w.source('csr_ben', bens, BEN);
    await w.source('csr_none', undefined);
    await w.source('csr_on_cal', work);

    expect(await w.service.linkSourceSignIns()).toBe(1);
    // the same email, an account that covers Drive: the source uses it now
    expect(await w.linked('csr_work')).toBe(work);
    // home's calendar account lacks Drive: the source keeps its own sign-in, which keeps working
    expect(await w.linked('csr_home')).toBe(ownHome);
    // no account for that email, or no email at all: as it was
    expect(await w.linked('csr_other')).toBe(ownOther);
    expect(await w.linked('csr_unnamed')).toBe(ownUnnamed);
    expect(await w.linked('csr_ben')).toBe(bens);
    expect(await w.linked('csr_none')).toBeUndefined();
    expect(await w.linked('csr_on_cal')).toBe(work);
    // one account everywhere: the old sign-in no source names any more is folded into the account (removed); the
    // ones a source still names stay, and keep working
    expect(await w.store.table('connections').get(ownWork)).toBeUndefined();
    for (const kept of [ownHome, ownOther, ownUnnamed, bens]) expect(await w.store.table('connections').get(kept)).toMatchObject({ status: 'connected' });

    // again: nothing more to move
    expect(await w.service.linkSourceSignIns()).toBe(0);
    expect(await w.linked('csr_work')).toBe(work);
  });

  it('moves a source whose own sign-in ran out to a working account for its email, but never to one that needs signing in again', async () => {
    const w = await world();
    const ownExpired = await w.connection('cnx_src_old', { system: DRIVE, status: 'expired', account: { label: 'ada@work.example' }, scopes: [DRIVE_PICKED] });
    await w.connection('cnx_cal_expired', { system: CAL, status: 'expired', account: { label: 'ada@work.example' }, scopes: [CAL_EVENTS, DRIVE_PICKED] });
    await w.source('csr_old', ownExpired);
    expect(await w.service.linkSourceSignIns()).toBe(0);
    expect(await w.linked('csr_old')).toBe(ownExpired);
    // a working account for that email (through the hub's own Google app, granted all of Drive)
    const fresh = await w.connection('cnx_cal_fresh', { system: CAL, via: 'own', account: { label: 'ada@work.example' }, scopes: [CAL_EVENTS, DRIVE_ALL] });
    expect(await w.service.linkSourceSignIns()).toBe(1);
    expect(await w.linked('csr_old')).toBe(fresh);
    expect(await w.store.table('connections').get(ownExpired)).toBeUndefined();
  });

  it('folds a sign-in no source names into the account for its email only when that account covers the kind', async () => {
    const w = await world();
    // unused sign-ins: one whose calendar account lacks Drive, one whose account covers it, one with no account
    const lacking = await w.connection('cnx_src_lacking', { system: DRIVE, account: { label: 'ada@home.example' }, scopes: [DRIVE_PICKED] });
    await w.connection('cnx_cal_home', { system: CAL, account: { label: 'ada@home.example' }, scopes: [CAL_EVENTS] });
    const covered = await w.connection('cnx_src_covered', { system: DRIVE, account: { label: 'ada@work.example' }, scopes: [DRIVE_PICKED], credentials: SecretId.parse('sec_old') });
    await w.connection('cnx_cal_work', { system: CAL, account: { label: 'ada@work.example' }, scopes: [CAL_EVENTS, DRIVE_PICKED] });
    const alone = await w.connection('cnx_src_alone', { system: DRIVE, account: { label: 'ada@other.example' }, scopes: [DRIVE_PICKED] });
    expect(await w.service.linkSourceSignIns()).toBe(0);
    expect(await w.store.table('connections').get(covered)).toBeUndefined();
    expect(await w.store.table('connections').get(lacking)).toMatchObject({ status: 'connected' });
    expect(await w.store.table('connections').get(alone)).toMatchObject({ status: 'connected' });
  });
});
