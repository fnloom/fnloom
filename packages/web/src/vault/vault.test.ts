/**
 * The Vault on the web: its words (a value's state never shows a secret, whose value, the set form's reading), the
 * person's page and the admin page (entries, those waiting first, the New entry dialog), an entry's page with its set
 * form (a secret typed into a masked field, sent once, never kept or shown again), clearing, and the audited reveal
 * behind its confirm.
 */
import { ApiError } from '@ayepi/core/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { notificationTarget } from '../app/routes.ts';
import { createAppRouter } from '../app/router.ts';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import { readValue, resolvesWords, settable, valueWords, waiting } from './logic.ts';

const KEY = 'sk-or-v1-abcdef0123456789';

describe('the vault\'s words', () => {
  it('never shows a secret\'s value: set or not, and its last four', () => {
    expect(valueWords({ set: false }, true)).toBe('Not set');
    expect(valueWords({ set: true, last4: '6789' }, true)).toBe('Set · ends in 6789');
    expect(valueWords({ set: true }, true)).toBe('Set');
    expect(valueWords({ set: true, value: 'eu-west-1' }, false)).toBe('eu-west-1');
    expect(valueWords({ set: true, value: { region: 'eu' } }, false)).toBe('{"region":"eu"}');
  });

  it('reads the set form\'s text as a value of the entry\'s type', () => {
    expect(readValue({ name: 'text' }, KEY)).toEqual({ ok: true, value: KEY });
    expect(readValue({ name: 'text' }, '  ')).toEqual({ ok: false, problem: 'Type the value first.' });
    expect(readValue({ name: 'obj', props: { user: { type: { name: 'text' } } } }, '{"user":"bob"}')).toEqual({ ok: true, value: { user: 'bob' } });
    expect(readValue({ name: 'obj', props: { user: { type: { name: 'text' } } } }, 'bob')).toEqual({ ok: false, problem: 'Write it as JSON (object { user }).' });
  });

  it('says whose value a person\'s runs use, and which values they may set', () => {
    expect(resolvesWords({ resolves: 'person', per: 'either' })).toBe('Your runs use your own value.');
    expect(resolvesWords({ resolves: 'none', per: 'person' })).toBe('Waiting for your own value.');
    expect(settable({ per: 'either', mayChange: false })).toEqual(['mine']);
    expect(settable({ per: 'shared', mayChange: true })).toEqual(['shared']);
    expect(waiting({ pending: true, mayChange: false, per: 'shared' })).toBe(false);
    expect(waiting({ pending: true, mayChange: false, per: 'person' })).toBe(true);
  });

  it('leads a vault notice to its entry, with its set form open', async () => {
    expect(await notificationTarget({ vault: 'openrouter_key', target: 'shared' }, () => Promise.resolve(undefined))).toEqual({ name: 'vault-entry', params: { name: 'openrouter_key' }, query: { set: 'shared' } });
  });
});

/** Mount the app, signed in (as an admin unless `member`), at a path. */
async function visit(path: string, member = false) {
  const fakes = fakeStores({ signedIn: true, member });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, router, app };
}

function find(selector: string, root: ParentNode = document.body): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (el === null) { throw new Error(`no ${selector}`); }
  return el;
}

async function typeInto(el: HTMLElement, value: string): Promise<void> {
  const box = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : el.querySelector('input, textarea');
  if (!(box instanceof HTMLInputElement || box instanceof HTMLTextAreaElement)) { throw new Error('not a text box'); }
  box.value = value;
  box.dispatchEvent(new Event('input'));
  await flushPromises();
}

let mounted: Awaited<ReturnType<typeof visit>> | undefined;
afterEach(() => { mounted?.app.unmount(); mounted = undefined; document.body.innerHTML = ''; });

describe('the vault pages', () => {
  it('lists the entries a person may see, those waiting first, with a banner and never a value', async () => {
    mounted = await visit('/vault');
    const rows = [...document.querySelectorAll('[data-vault-entry]')].map((row) => row.getAttribute('data-vault-entry'));
    expect(rows).toEqual(['openrouter_key', 'home_region', 'github_token']);
    expect(find('[data-vault-entry="openrouter_key"] [data-testid="vault-waiting"]').textContent).toContain('Waiting for a value');
    expect(find('[data-vault-entry="home_region"] [data-testid="vault-value"]').textContent).toBe('eu-west-1');
    expect(find('[data-testid="vault-waiting-banner"]').textContent).toContain('2 entries wait');
    // the nav has the Vault for everyone
    expect(document.querySelector('a[href="/vault"]')).not.toBeNull();
  });

  it('declares an entry from the New entry dialog and opens it', async () => {
    mounted = await visit('/vault');
    find('[data-testid="vault-new"]').click();
    await flushPromises();
    await typeInto(find('[data-testid="vault-declare-name"]'), 'maps_api_key');
    find('[data-testid="vault-declare-save"]').click();
    await flushPromises();
    expect(mounted.vault.vaultDeclare.calls[0]?.[0]).toMatchObject({ name: 'maps_api_key', secret: true, per: 'shared', hosts: [] });
    // the entry's page loads on first visit
    await vi.waitFor(() => { expect(mounted?.router.currentRoute.value.fullPath).toBe('/vault/maps_api_key'); });
  });

  it('sets a secret through the set form: typed masked, sent once, then gone; only its last four come back', async () => {
    mounted = await visit('/vault/openrouter_key?set=shared');
    const field = find('[data-testid="vault-set-value"] input');
    expect(field.getAttribute('type')).toBe('password');
    expect(find('[data-testid="vault-hosts"]').textContent).toBe('openrouter.ai');
    await typeInto(field, KEY);
    find('[data-testid="vault-set-save"]').click();
    await flushPromises();
    expect(mounted.vault.vaultSet.calls).toEqual([[{ name: 'openrouter_key', target: 'shared', value: KEY }]]);
    expect(find('[data-testid="vault-shared-state"]').textContent).toContain('Set · ends in 6789');
    // the form closed, the address bar carries no value, and the page shows none
    expect(document.querySelector('[data-testid="vault-set-form"]')).toBeNull();
    expect(mounted.router.currentRoute.value.fullPath).toBe('/vault/openrouter_key');
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('says what is wrong with a value before sending, and what the hub refused after', async () => {
    mounted = await visit('/vault/openrouter_key?set=shared');
    find('[data-testid="vault-set-save"]').click();
    await flushPromises();
    expect(find('[data-testid="vault-set-problem"]').textContent).toBe('Type the value first.');
    mounted.vault.vaultSet.call = () => Promise.reject(new ApiError(403, 'VAULT_NOT_ALLOWED', 'Only an admin sets openrouter_key\'s shared value.'));
    await typeInto(find('[data-testid="vault-set-value"] input'), KEY);
    find('[data-testid="vault-set-save"]').click();
    await flushPromises();
    expect(find('[data-testid="vault-set-problem"]').textContent).toContain('Only an admin sets');
    // the typed value is not kept after a refusal either
    expect(find('[data-testid="vault-set-value"] input')).toHaveProperty('value', '');
  });

  it('reveals a value only after the confirm, saying the owner is told, and hides it again', async () => {
    mounted = await visit('/vault/openrouter_key?set=shared');
    await typeInto(find('[data-testid="vault-set-value"] input'), KEY);
    find('[data-testid="vault-set-save"]').click();
    await flushPromises();
    find('[data-testid="vault-reveal-shared"]').click();
    await flushPromises();
    expect(document.body.textContent).toContain('its owner is told');
    expect(mounted.vault.vaultReveal.calls).toHaveLength(0);
    find('[data-testid="confirm"]').click();
    await flushPromises();
    expect(mounted.vault.vaultReveal.calls).toEqual([[{ name: 'openrouter_key', target: 'shared' }]]);
    expect(find('[data-testid="vault-revealed"]').textContent).toContain(KEY);
    find('[data-testid="vault-hide"]').click();
    await flushPromises();
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('hides a revealed value on moving to another entry, and never shows one revealed after leaving', async () => {
    mounted = await visit('/vault/openrouter_key?set=shared');
    await typeInto(find('[data-testid="vault-set-value"] input'), KEY);
    find('[data-testid="vault-set-save"]').click();
    await flushPromises();
    find('[data-testid="vault-reveal-shared"]').click();
    await flushPromises();
    find('[data-testid="confirm"]').click();
    await flushPromises();
    expect(find('[data-testid="vault-revealed"]').textContent).toContain(KEY);
    // the same page, another entry (back and forward reuse it too)
    await mounted.router.push('/vault/home_region');
    await flushPromises();
    expect(document.querySelector('[data-testid="vault-revealed"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
    // a reveal still on its way when the person moves on is dropped
    await mounted.router.push('/vault/openrouter_key');
    await flushPromises();
    let answer: (value: { value: string }) => void = () => undefined;
    mounted.vault.vaultReveal.call = () => new Promise((resolve) => { answer = resolve; });
    find('[data-testid="vault-reveal-shared"]').click();
    await flushPromises();
    find('[data-testid="confirm"]').click();
    await flushPromises();
    await mounted.router.push('/vault/home_region');
    await flushPromises();
    answer({ value: KEY });
    await flushPromises();
    expect(document.querySelector('[data-testid="vault-revealed"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('drops a slow answer for the entry it left, showing the one it moved to', async () => {
    mounted = await visit('/vault/home_region');
    const original = mounted.vault.vaultGet.call.bind(mounted.vault.vaultGet);
    const real: typeof original = (input) => original(input);
    let answer: () => void = () => undefined;
    mounted.vault.vaultGet.call = (input) => (input.name === 'openrouter_key' ? new Promise((resolve) => { answer = () => { resolve(real(input)); }; }) : real(input));
    await mounted.router.push('/vault/openrouter_key');
    await flushPromises();
    await mounted.router.push('/vault/github_token');
    await flushPromises();
    expect(find('[data-testid="vault-hosts"]').textContent).toContain('api.github.com');
    // openrouter_key's answer comes last, and is dropped
    answer();
    await flushPromises();
    expect(find('[data-testid="vault-hosts"]').textContent).toContain('api.github.com');
    expect(document.querySelector('[data-testid="vault-audit"]')).toBeNull();
  });

  it('gives a person their own value on an entry each person sets, and clears it', async () => {
    mounted = await visit('/vault/github_token');
    expect(document.querySelector('[data-testid="vault-shared"]')).toBeNull();
    find('[data-testid="vault-set-mine"]').click();
    await flushPromises();
    await typeInto(find('[data-testid="vault-set-value"] input'), 'ghp_0123456789abcdef');
    find('[data-testid="vault-set-save"]').click();
    await flushPromises();
    expect(mounted.vault.vaultSet.calls[0]?.[0]).toEqual({ name: 'github_token', target: 'mine', value: 'ghp_0123456789abcdef' });
    expect(find('[data-testid="vault-mine-state"]').textContent).toContain('ends in cdef');
    find('[data-testid="vault-clear-mine"]').click();
    await flushPromises();
    expect(mounted.vault.vaultClear.calls[0]?.[0]).toEqual({ name: 'github_token', target: 'mine' });
  });

  it('lets an admin allow a host a fn asked for, or refuse it; a member only sees it waits', async () => {
    mounted = await visit('/vault/github_token');
    const request = find('[data-host-request="uploads.github.com"]');
    expect(request.textContent).toContain('Waiting for an admin');
    expect(request.textContent).toContain('code/gh_upload');
    find('[data-testid="vault-host-allow"]', request).click();
    await flushPromises();
    expect(mounted.vault.vaultHostDecide.calls[0]?.[0]).toEqual({ name: 'github_token', host: 'uploads.github.com', allow: true });
    expect(document.querySelector('[data-testid="vault-host-requests"]')).toBeNull();
    expect(find('[data-testid="vault-hosts"]').textContent).toContain('uploads.github.com');
    mounted.app.unmount();
    document.body.innerHTML = '';
    mounted = await visit('/vault/github_token');
    find('[data-testid="vault-host-refuse"]').click();
    await flushPromises();
    expect(mounted.vault.vaultHostDecide.calls[0]?.[0]).toEqual({ name: 'github_token', host: 'uploads.github.com', allow: false });
    expect(find('[data-host-request="uploads.github.com"]').textContent).toContain('Refused');
    mounted.app.unmount();
    document.body.innerHTML = '';
    // a member sees that it waits, with no buttons
    mounted = await visit('/vault/github_token', true);
    expect(find('[data-testid="vault-host-requests"]').textContent).toContain('An admin allows or refuses it');
    expect(document.querySelector('[data-testid="vault-host-allow"]')).toBeNull();
  });

  it('leads a host question in the inbox to its entry', async () => {
    expect(await notificationTarget({ vault: 'github_token', target: 'hosts' }, () => Promise.resolve(undefined))).toEqual({ name: 'vault-entry', params: { name: 'github_token' } });
  });

  it('shows its owner the rules, the hosts and the audit, and lists every entry in the admin area', async () => {
    mounted = await visit('/admin/vault/openrouter_key');
    expect(find('[data-testid="vault-rules"]').textContent).toContain('Whose runs may use it');
    expect(find('[data-testid="vault-audit"]').textContent).toContain('Declared');
    expect(find('[data-testid="vault-placeholder"]').textContent).toBe('⟦vault:openrouter_key⟧');
    mounted.app.unmount();
    document.body.innerHTML = '';
    mounted = await visit('/admin/vault');
    expect(document.querySelectorAll('[data-vault-entry]')).toHaveLength(3);
    expect(find('[data-vault-entry="openrouter_key"] a').getAttribute('href')).toBe('/admin/vault/openrouter_key');
  });
});
