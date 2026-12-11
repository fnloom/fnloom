/**
 * The warning before disconnecting an account that sources use (Phil, 2026-12-11: "Yes, warn and list them"): on the
 * connect page and in Settings › Connections, an account sources sign in with asks first, listing them and saying they
 * pause until the person signs in again; Cancel keeps it, Disconnect disconnects it. An account no source uses is
 * disconnected at once, as before.
 */
import { ConnectionId, IDS, type ConnectionSource, type ConnectPage } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { fakeChat, fakeChatApi } from '../chat/test/fakes.ts';
import { STORES } from '../state/stores.ts';
import { calendarConnection, fakeConnectionsApi } from '../test/connections.ts';
import { fakeStores } from '../test/fakes.ts';
import { fakePickerApi } from '../test/pickers.ts';
import { disconnectWords } from './disconnect.ts';

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

const ada = (id: string, label: string, change: Partial<Parameters<typeof calendarConnection>[1]> = {}) =>
  calendarConnection('act_ada', { id: ConnectionId.parse(id), account: { label }, ...change });
const source = (id: string, name: string): ConnectionSource => ({ id: IDS.contextSource.parse(id), name, kind: 'google-drive' });

/** Mount the app at `path`, signed in as Ada, over one connect page and the sources each account has. */
async function visit(path: string, connect: Partial<ConnectPage>, sources: Record<string, ConnectionSource[]>) {
  const fakes = fakeStores({ signedIn: true });
  const api = { ...fakeChatApi(), ...fakePickerApi(false), ...fakeConnectionsApi(connect, sources) };
  const { chat } = fakeChat({ api });
  const stores = { ...fakes.stores, chat };
  const router = createAppRouter(stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: stores } } });
  await flushPromises();
  return { api, app };
}

const testid = (id: string): HTMLElement | null => document.querySelector(`[data-testid="${id}"]`);
const click = async (element: HTMLElement | null | undefined): Promise<void> => { element?.click(); await flushPromises(); };
/** Choose "Disconnect" in an account's menu (the accounts list). */
async function menuDisconnect(label: string): Promise<void> {
  await click(document.querySelector<HTMLElement>(`[data-account="${label}"] [data-testid="connection-account-menu"]`));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent.includes('Disconnect')));
}
const listed = (): string[] => [...document.querySelectorAll('[data-testid="disconnect-warning-sources"] li')].map((li) => li.textContent.trim());

describe('the warning before disconnecting an account sources use', () => {
  it('says what pauses, one source or several', () => {
    const connection = ada('cnx_work', 'ada@work.example');
    expect(disconnectWords({ connection, sources: [source('csr_a', 'Receipts')] })).toBe('This source signs in with this account. It will pause until you sign in again.');
    expect(disconnectWords({ connection, sources: [source('csr_a', 'Receipts'), source('csr_b', 'Team drive')] }))
      .toBe('These 2 sources sign in with this account. They will pause until you sign in again.');
  });

  it('on the connect page: lists the sources, Cancel keeps the account, Disconnect disconnects it', async () => {
    const { api, app } = await visit('/connect/calendar', { connections: [ada('cnx_work', 'ada@work.example', { isDefault: true })] }, {
      cnx_work: [source('csr_a', 'Receipts'), source('csr_b', 'Team drive')],
    });
    await click(testid('connect-remove'));
    expect(api.connectionSources.calls).toEqual([[{ connection: 'cnx_work' }]]);
    expect(api.disconnect.calls).toEqual([]);
    const dialog = testid('disconnect-warning');
    expect(dialog?.textContent).toContain('Disconnect ada@work.example?');
    expect(dialog?.textContent).toContain('They will pause until you sign in again.');
    expect(listed()).toEqual(['Receipts', 'Team drive']);

    await click([...document.querySelectorAll<HTMLElement>('[data-testid="disconnect-warning"] button')].find((button) => button.textContent.trim() === 'Cancel'));
    expect(testid('disconnect-warning')).toBeNull();
    expect(api.disconnect.calls).toEqual([]);

    await click(testid('connect-remove'));
    await click(testid('disconnect-warning-confirm'));
    expect(api.disconnect.calls).toEqual([[{ connection: 'cnx_work' }]]);
    expect(testid('disconnect-warning')).toBeNull();
    app.unmount();
  });

  it('on the connect page: an account no source uses is disconnected at once', async () => {
    const { api, app } = await visit('/connect/calendar', {
      connections: [ada('cnx_work', 'ada@work.example', { isDefault: true, createdAt: 2 }), ada('cnx_home', 'ada@home.example', { createdAt: 3 })],
    }, { cnx_work: [source('csr_a', 'Receipts')] });
    await menuDisconnect('ada@home.example');
    expect(testid('disconnect-warning')).toBeNull();
    expect(api.disconnect.calls).toEqual([[{ connection: 'cnx_home' }]]);
    app.unmount();
  });

  it('in Settings › Connections: the same warning from the account\'s menu', async () => {
    const { api, app } = await visit('/settings/connections', {
      connections: [ada('cnx_work', 'ada@work.example', { isDefault: true, createdAt: 2 }), ada('cnx_home', 'ada@home.example', { createdAt: 3 })],
    }, { cnx_home: [source('csr_c', 'Family photos')] });
    expect(testid('settings-connections')).not.toBeNull();
    await menuDisconnect('ada@home.example');
    expect(testid('disconnect-warning')?.textContent).toContain('This source signs in with this account. It will pause until you sign in again.');
    expect(listed()).toEqual(['Family photos']);
    expect(api.disconnect.calls).toEqual([]);
    await click(testid('disconnect-warning-confirm'));
    expect(api.disconnect.calls).toEqual([[{ connection: 'cnx_home' }]]);
    app.unmount();
  });
});
