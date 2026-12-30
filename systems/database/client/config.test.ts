/**
 * The database system's config page: the problems people must fix for each kind of connection and for chosen people,
 * the connection test in words, and the page itself: a first run says where to start, switching kind shows only that
 * kind's fields (and keeps what was typed for the other), and Test connection sends what is typed.
 */
import type { Delivery } from '@fnloom/sdk';
import { SECRET_KEPT } from '@fnloom/sdk/client-ui/state';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { database, type ConnectionCheckValue } from '../shared/index.ts';
import { trustsCertificate, withCaFile, connectionOutcome, databaseProblems, EMPTY_CONFIG, untestable, type DatabaseConfigValue } from './config.ts';
import DatabaseConfigPage from './DatabaseConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const SHOP: DatabaseConfigValue = { ...EMPTY_CONFIG, label: 'Shop orders' };

describe('the database config’s problems', () => {
  it('asks for a name and the fields of each kind', () => {
    expect(databaseProblems(EMPTY_CONFIG)).toEqual({ label: ['Give it a short name people read, such as “Shop orders”.'] });
    expect(databaseProblems({ ...SHOP, connection: { kind: 'sqlite-new', path: 'data/shop.db' } })['connection.path']?.[0]).toContain('Only a file name');
    expect(databaseProblems({ ...SHOP, connection: { kind: 'sqlite-file', path: 'shop.db' } })['connection.path']?.[0]).toContain('isn’t a full path');
    expect(databaseProblems({ ...SHOP, connection: { kind: 'postgres', url: 'mysql://x' } })['connection.url']?.[0]).toContain('postgres://');
    expect(databaseProblems({ ...SHOP, connection: { kind: 'postgres', url: SECRET_KEPT } })).toEqual({});
    const server = databaseProblems({ ...SHOP, connection: { kind: 'sqlserver', host: '', database: '', user: '', password: '', port: 70_000 } });
    expect(Object.keys(server).sort()).toEqual(['connection.database', 'connection.host', 'connection.password', 'connection.port', 'connection.user']);
  });

  it('takes a SQL Server\'s certificate as it is only on this machine unless told, and wants a full path to an authority file', () => {
    const remote = { kind: 'sqlserver', host: 'sql.example.com', database: 'shop', user: 'u', password: 'p' } as const;
    expect(trustsCertificate(remote)).toBe(false);
    expect(trustsCertificate({ ...remote, host: 'localhost' })).toBe(true);
    expect(trustsCertificate({ ...remote, trustServerCertificate: true })).toBe(true);
    expect(withCaFile(remote, ' /etc/ssl/ca.pem ')).toEqual({ ...remote, caFile: '/etc/ssl/ca.pem' });
    expect(withCaFile({ ...remote, caFile: '/etc/ssl/ca.pem' }, '  ')).toEqual(remote);
    expect(databaseProblems({ ...SHOP, connection: { ...remote, caFile: 'ca.pem' } })['connection.caFile']?.[0]).toContain('isn’t a full path');
    expect(databaseProblems({ ...SHOP, connection: { ...remote, caFile: '/etc/ssl/ca.pem' } })).toEqual({});
  });

  it('asks chosen people for at least one', () => {
    expect(databaseProblems({ ...SHOP, audience: { visibility: 'shared', with: [] } })['audience.with']?.[0]).toContain('at least one');
  });

  it('says what the test found, and what it waits for', () => {
    expect(connectionOutcome({ ok: true, dialect: 'postgres', tables: 12 })).toEqual({ ok: true, title: 'Connected: 12 tables', detail: undefined });
    expect(connectionOutcome({ ok: true, dialect: 'sqlite', made: true, where: '/data/shop.db' })).toMatchObject({ ok: true, title: 'Ready: the file will be made on the first start' });
    expect(connectionOutcome({ ok: false, dialect: 'sqlserver', refused: true, problem: 'no' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
    expect(untestable({ kind: 'sqlserver', host: 'h', database: 'd', user: 'u', password: '' })).toContain('password');
    expect(untestable({ kind: 'postgres', url: SECRET_KEPT })).toBe('');
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

function page(config: DatabaseConfigValue | undefined) {
  const changes: DatabaseConfigValue[] = [];
  const send = { test_connection: vi.fn((_input: unknown) => answered<ConnectionCheckValue>({ ok: true, dialect: 'postgres', tables: 3 })) };
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'database', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs here')) });
  const wrapper = mount(DatabaseConfigPage, {
    props: {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for the system client: the page only sends its checks
      config, type: database.defs.config, validate: () => Promise.resolve([]), system: { online: true, send, run } as never,
      change: (value: DatabaseConfigValue) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, send };
}

describe('the database config page', () => {
  it('starts a first run with where to begin, and a new database', async () => {
    const { wrapper } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('Start here: connect a database');
    expect(wrapper.find('[data-testid="database-file"]').exists()).toBe(true);
  });

  it('shows one kind’s fields at a time, keeping what was typed for another', async () => {
    const { wrapper, changes } = page(SHOP);
    await wrapper.find('[data-testid="database-file"] input').setValue('shop.db');
    await wrapper.find('[data-testid="database-kind"] [data-choice="postgres"] input').setValue(true);
    expect(changes.at(-1)?.connection).toEqual({ kind: 'postgres', url: '' });
    expect(wrapper.find('[data-testid="database-file"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="database-url"]').exists()).toBe(true);
    await wrapper.find('[data-testid="database-kind"] [data-choice="sqlite-new"] input').setValue(true);
    expect(changes.at(-1)?.connection).toEqual({ kind: 'sqlite-new', path: 'shop.db' });
  });

  it('tests the connection that is typed', async () => {
    const { wrapper, send } = page({ ...SHOP, connection: { kind: 'postgres', url: 'postgres://ada:pw@db:5432/shop' } });
    await wrapper.find('[data-testid="database-test"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.test_connection).toHaveBeenCalledWith({ connection: { kind: 'postgres', url: 'postgres://ada:pw@db:5432/shop' } });
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('Connected: 3 tables');
  });
});
