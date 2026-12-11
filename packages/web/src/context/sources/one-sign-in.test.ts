/**
 * One sign-in for the connect page and the sources: the add-source wizard's sign-in step for Google Drive offers the
 * person's Google accounts they already have (a calendar's connect page, another source) instead of a second sign-in:
 * the default chosen for them, another one picked, "Add another account" for a new one, and an account that wasn't
 * granted Drive signed in to again with Drive's access too (the same account, not a new one).
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SourceWizard from './components/SourceWizard.vue';
import { DRIVE_KIND, fakeSources, googleAccount, SAMPLE_KINDS, SourcesDouble, T_SOURCES } from './test/fakes.ts';

const KINDS = [...SAMPLE_KINDS.filter((one) => one.kind !== 'google-drive'), DRIVE_KIND];
const RETURN_TO = '/context?tab=sources&signedIn=1';
const DRIVE_PICKED = 'https://www.googleapis.com/auth/drive.file';
/** A time after the accounts were made (an account renewed in place). */
const T_LATER = T_SOURCES + 60_000;

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const click = async (selector: string): Promise<void> => { q(selector)?.click(); await flushPromises(); };
const next = (): Promise<void> => click('[data-testid="source-next"]');
const checked = (): string | undefined => q<HTMLInputElement>('[data-testid="source-connections"] input:checked')?.value;
async function pick(id: string): Promise<void> {
  const input = q<HTMLInputElement>(`[data-connection="${id}"] input`);
  if (input !== null) { input.checked = true; input.dispatchEvent(new Event('change')); }
  await flushPromises();
}
/** The sign-in finished in another tab: this tab gets focus back. */
async function backFromTab(): Promise<void> {
  window.dispatchEvent(new Event('focus'));
  await flushPromises();
}

/** The wizard on fakes, at Google Drive's sign-in and location step. */
async function atDrive(state: SourcesDouble) {
  const fakes = fakeSources(state);
  const wrapper = mount(SourceWizard, {
    props: { open: true, store: fakes.sources, kinds: KINDS, groups: [{ value: 'shared', label: 'Shared' }], defaultGroup: 'shared' }, attachTo: document.body,
  });
  await flushPromises();
  await click('[data-kind="google-drive"]');
  await next();
  expect(q('[data-testid="source-where"]')).not.toBeNull();
  return { ...fakes, wrapper };
}

/** Name the source, go through the remaining steps and preview: the source is saved with the sign-in chosen. */
async function saveIt(): Promise<void> {
  await next();
  const name = q<HTMLInputElement>('[data-testid="source-name"] input');
  if (name !== null) { name.value = 'Team drive'; name.dispatchEvent(new Event('input')); }
  await flushPromises();
  for (let i = 0; i < 4; i += 1) { await next(); }
  await click('[data-testid="source-preview"]');
}

/** A tab the sign-in opens (the test browser's opener can be cut like a real one's). */
function signInTab() {
  const tab = window.open('about:blank', '_blank');
  if (tab === null) { throw new Error('the test browser opened no tab'); }
  Object.defineProperty(tab, 'opener', { value: window, writable: true });
  return vi.spyOn(window, 'open').mockReturnValue(tab);
}

describe('the Drive wizard reuses the person\'s Google accounts', () => {
  it('chooses their default account, starts no second sign-in, and saves the source on it', async () => {
    const state = new SourcesDouble(false);
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true }), googleAccount('cnx_home', 'ada@home.example')];
    const { wrapper, signIn, api } = await atDrive(state);
    expect(signIn.sourceConnections.calls).toEqual([[{ kind: 'google-drive' }]]);
    expect(q('[data-testid="source-where"] h4')?.textContent).toBe('Your Google accounts');
    // the default, marked and chosen for them; the sign-in buttons wait behind "Add another account"
    expect(checked()).toBe('cnx_work');
    expect(q('[data-connection="cnx_work"] [data-testid="source-connection-default"]')?.textContent).toBe('Default');
    expect(q('[data-connection="cnx_home"] [data-testid="source-connection-default"]')).toBeNull();
    expect(q('[data-testid="source-signin-fnloom"]')).toBeNull();
    expect(q('[data-testid="source-add-account"]')?.textContent).toContain('Add another account');
    expect(q('[data-testid="source-connection-lacks"]')).toBeNull();
    await saveIt();
    expect(signIn.connectSource.calls).toEqual([]);
    expect(signIn.connectCode.calls).toEqual([]);
    expect(api.add.calls[0]?.[0]).toMatchObject({ kind: 'google-drive', name: 'Team drive', connection: 'cnx_work' });
    wrapper.unmount();
  });

  it('picks the second account instead', async () => {
    const state = new SourcesDouble(false);
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true }), googleAccount('cnx_home', 'ada@home.example')];
    const { wrapper, signIn, api } = await atDrive(state);
    await pick('cnx_home');
    expect(checked()).toBe('cnx_home');
    await saveIt();
    expect(signIn.connectSource.calls).toEqual([]);
    expect(api.add.calls[0]?.[0]).toMatchObject({ kind: 'google-drive', connection: 'cnx_home' });
    wrapper.unmount();
  });

  it('adds another account: the normal sign-in, and the new account chosen when it comes back', async () => {
    const open = signInTab();
    const state = new SourcesDouble(false);
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true })];
    const { wrapper, signIn, api } = await atDrive(state);
    await click('[data-testid="source-add-account"]');
    expect(q('[data-testid="source-add-account"]')).toBeNull();
    await click('[data-testid="source-signin-fnloom"]');
    // a new account: no account named to sign in to again
    expect(signIn.connectSource.calls).toEqual([[{ kind: 'google-drive', returnTo: RETURN_TO, via: 'fnloom' }]]);
    expect(open).toHaveBeenCalled();
    // one account everywhere: the new account is on the provider's connect page, like any other
    state.connections = [...state.connections, googleAccount('cnx_new', 'ada@new.example')];
    await backFromTab();
    expect(checked()).toBe('cnx_new');
    expect(q('[data-testid="source-signin-waiting"]')).toBeNull();
    // the buttons go back behind "Add another account"
    expect(q('[data-testid="source-add-account"]')).not.toBeNull();
    await saveIt();
    expect(api.add.calls[0]?.[0]).toMatchObject({ connection: 'cnx_new' });
    wrapper.unmount();
  });

  it('adds another account that turns out to be one they have: that account, renewed in place with Drive, is chosen', async () => {
    signInTab();
    const state = new SourcesDouble(false);
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true }), googleAccount('cnx_home', 'ada@home.example', { missingScopes: [DRIVE_PICKED] })];
    const { wrapper, signIn, api } = await atDrive(state);
    expect(checked()).toBe('cnx_work');
    await click('[data-testid="source-add-account"]');
    await click('[data-testid="source-signin-fnloom"]');
    expect(signIn.connectSource.calls).toEqual([[{ kind: 'google-drive', returnTo: RETURN_TO, via: 'fnloom' }]]);
    // Google's chooser: they picked their home account, which the hub renewed in place (the same id, Drive granted now)
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true }), googleAccount('cnx_home', 'ada@home.example', { updatedAt: T_LATER })];
    await backFromTab();
    expect(checked()).toBe('cnx_home');
    expect(q('[data-testid="source-signin-waiting"]')).toBeNull();
    expect(q('[data-testid="source-add-account"]')).not.toBeNull();
    await saveIt();
    expect(api.add.calls[0]?.[0]).toMatchObject({ connection: 'cnx_home' });
    wrapper.unmount();
  });

  it('goes straight to signing in when the person has no Google account here', async () => {
    const { wrapper } = await atDrive(new SourcesDouble(false));
    expect(q('[data-testid="source-where"] h4')?.textContent).toBe('Sign in to Google');
    expect(q('[data-testid="source-add-account"]')).toBeNull();
    expect(q('[data-testid="source-signin-fnloom"]')).not.toBeNull();
    wrapper.unmount();
  });

  it('signs in to an account without Drive again, with Drive\'s access too, and keeps it chosen', async () => {
    signInTab();
    const state = new SourcesDouble(false);
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true }), googleAccount('cnx_home', 'ada@home.example', { missingScopes: [DRIVE_PICKED] })];
    const { wrapper, signIn, api } = await atDrive(state);
    expect(q('[data-connection="cnx_home"]')?.textContent).toContain('Needs Google Drive access');
    await pick('cnx_home');
    const lacks = q('[data-testid="source-connection-lacks"]');
    expect(lacks?.textContent).toContain('ada@home.example hasn’t allowed Google Drive access yet');
    await click('[data-testid="source-connection-renew"]');
    // the same account, signed in to again (the first way offered), not a new one
    expect(signIn.connectSource.calls).toEqual([[{ kind: 'google-drive', returnTo: RETURN_TO, via: 'fnloom', renew: 'cnx_home' }]]);
    expect(q('[data-testid="source-signin-waiting"]')).not.toBeNull();
    // renewed in place: the same id, nothing lacking now
    state.connections = [googleAccount('cnx_work', 'ada@work.example', { isDefault: true }), googleAccount('cnx_home', 'ada@home.example')];
    await backFromTab();
    expect(checked()).toBe('cnx_home');
    expect(q('[data-testid="source-connection-lacks"]')).toBeNull();
    expect(q('[data-testid="source-signin-waiting"]')).toBeNull();
    await saveIt();
    expect(api.add.calls[0]?.[0]).toMatchObject({ connection: 'cnx_home' });
    wrapper.unmount();
  });
});
