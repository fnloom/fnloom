/**
 * Sources that sign in and ask where their files are (a cloud kind a system brings): the draft read into arguments with
 * its location and sign-in (and back), the wizard's "Sign in and location" step (choosing a sign-in, starting one in a
 * new tab, a pasted token, a folder tree, required fields, a sign-in that must be made again), a preview with nothing
 * picked, and a source paused for its sign-in signed in again and resumed.
 */
import { CONNECTION_NEEDED, IDS, type ContextSourceRecord } from '@fnloom/core';
import { ApiError } from '@ayepi/core/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STORES } from '../../state/stores.ts';
import { failingCaller, fakeCaller, fakeStores } from '../../test/fakes.ts';
import SourceDetail from './components/SourceDetail.vue';
import SourceWizard from './components/SourceWizard.vue';
import { addArgs, asksWhere, blankDraft, draftOf, KIND_ICONS, KIND_WORDS, listedByHub, updateArgs, whereProblem, withLocationField } from './logic/sources.ts';
import SourceWhere from './components/SourceWhere.vue';
import { fakeSources, FS_KIND, GITHUB_KIND, githubConnection, SAMPLE_KINDS, SourcesDouble, sourceRecord } from './test/fakes.ts';

const KINDS = [...SAMPLE_KINDS.filter((one) => one.kind !== 'github'), GITHUB_KIND];
const RETURN_TO = '/context?tab=sources&signedIn=1';

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('a source that signs in, the pure parts', () => {
  it('has words and an icon for every kind, GitHub too', () => {
    expect(KIND_WORDS.github).toBe('GitHub');
    expect(KIND_ICONS.github).toBe('code');
  });

  it('asks where for a kind that signs in or has location fields, and lists by hub for a cloud kind', () => {
    expect(asksWhere(GITHUB_KIND)).toBe(true);
    expect(asksWhere({ location: [{ name: 'path', label: 'Path' }] })).toBe(true);
    expect(asksWhere(SAMPLE_KINDS[0])).toBe(false);
    expect(listedByHub(GITHUB_KIND)).toBe(true);
    expect(listedByHub(SAMPLE_KINDS[0])).toBe(false);
    expect(listedByHub(SAMPLE_KINDS[2])).toBe(false);
  });

  it('wants a sign-in, then each required field', () => {
    expect(whereProblem(GITHUB_KIND, { location: {}, connection: '' })).toBe('Choose a sign-in, or sign in.');
    expect(whereProblem(GITHUB_KIND, { location: { repo: '  ' }, connection: 'cnx_a' })).toBe('Fill in Repository.');
    expect(whereProblem(GITHUB_KIND, { location: { repo: 'acme/handbook' }, connection: 'cnx_a' })).toBe('');
  });

  it('clears the picked fields after one that changed', () => {
    const location = { repo: 'acme/handbook', branch: 'main', folder: 'docs' };
    expect(withLocationField(GITHUB_KIND, location, 'repo', 'acme/site')).toEqual({ repo: 'acme/site', branch: 'main' });
    expect(withLocationField(GITHUB_KIND, location, 'repo', 'acme/handbook')).toEqual(location);
    expect(withLocationField(GITHUB_KIND, location, 'branch', 'dev')).toEqual({ repo: 'acme/handbook', branch: 'dev' });
  });

  it('sends the location (trimmed, empty fields left out) and the sign-in with a new source', () => {
    const read = addArgs({ ...blankDraft('github', 'shared'), name: 'Handbook', location: { repo: ' acme/handbook ', branch: '', folder: 'docs' }, connection: 'cnx_gh_ada' });
    expect(read.ok && read.value).toMatchObject({ kind: 'github', location: { repo: 'acme/handbook', folder: 'docs' }, connection: 'cnx_gh_ada' });
    const plain = addArgs({ ...blankDraft('zip', 'shared'), name: 'Docs' });
    expect(plain.ok && 'location' in plain.value).toBe(false);
    expect(plain.ok && 'connection' in plain.value).toBe(false);
  });

  it('reads a source\'s location and sign-in back, and sends only what changed (null takes the sign-in off)', () => {
    const source: ContextSourceRecord = sourceRecord({ id: IDS.contextSource.parse('csr_gh'), name: 'Handbook', kind: 'github', location: { repo: 'acme/handbook' }, connection: 'cnx_old' });
    const draft = draftOf(source);
    expect(draft).toMatchObject({ location: { repo: 'acme/handbook' }, connection: 'cnx_old' });
    const same = updateArgs(source, draft);
    expect(same.ok && ('location' in same.value || 'connection' in same.value)).toBe(false);
    const moved = updateArgs(source, { ...draft, location: { repo: 'acme/handbook', folder: 'docs' }, connection: 'cnx_new' });
    expect(moved.ok && moved.value).toMatchObject({ location: { repo: 'acme/handbook', folder: 'docs' }, connection: 'cnx_new' });
    const off = updateArgs(source, { ...draft, connection: '' });
    expect(off.ok && off.value.connection).toBe(null);
  });
});

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const click = async (selector: string): Promise<void> => { q(selector)?.click(); await flushPromises(); };
const next = (): Promise<void> => click('[data-testid="source-next"]');
const problem = (): string => q('[data-testid="source-problem"]')?.textContent ?? '';
/** The choice buttons shown, by their words. */
const choiceWords = (): string[] => [...document.querySelectorAll('[data-testid="source-choice"]')].map((one) => one.textContent.trim());
async function chooseOption(words: string): Promise<void> {
  [...document.querySelectorAll<HTMLElement>('[data-testid="source-choice"]')].find((one) => one.textContent.trim() === words)?.click();
  await flushPromises();
}
/** The Choose… button of a location field. */
const browse = (field: string): Promise<void> => click(`[data-testid="source-where-${field}"] [data-testid="source-browse"]`);
const checked = (): string | undefined => q<HTMLInputElement>('[data-testid="source-connections"] input:checked')?.value;

/** The wizard on fakes, at its sign-in and location step for GitHub. */
async function atWhere(state = new SourcesDouble()) {
  const fakes = fakeSources(state);
  const wrapper = mount(SourceWizard, {
    props: { open: true, store: fakes.sources, kinds: KINDS, groups: [{ value: 'shared', label: 'Shared' }], defaultGroup: 'shared' }, attachTo: document.body,
  });
  await flushPromises();
  await click('[data-kind="github"]');
  await next();
  expect(q('[data-testid="source-where"]')).not.toBeNull();
  return { ...fakes, wrapper };
}

describe('the wizard\'s sign-in and location step', () => {
  it('chooses one of the person\'s sign-ins, then a repository and a folder deep in its tree, and previews with nothing picked', async () => {
    const state = new SourcesDouble(false);
    state.connections = [githubConnection('cnx_gh_ada', 'ada-codes'), githubConnection('cnx_gh_work', 'ada-at-acme')];
    const { wrapper, signIn, api } = await atWhere(state);
    expect(signIn.sourceConnections.calls).toEqual([[{ kind: 'github' }]]);
    expect(signIn.signInWays.calls).toEqual([[{ provider: 'github', scopes: ['repo'] }]]);
    expect(q('[data-testid="source-connections"]')?.textContent).toContain('ada-at-acme');
    expect(q('[data-testid="source-connections"]')?.textContent).toContain('Through fnloom.com');
    // two sign-ins: none chosen for the person
    expect(checked()).toBeUndefined();
    await next();
    expect(problem()).toContain('Choose a sign-in');
    const work = q<HTMLInputElement>('[data-connection="cnx_gh_work"] input');
    if (work !== null) { work.checked = true; work.dispatchEvent(new Event('change')); }
    await flushPromises();
    expect(checked()).toBe('cnx_gh_work');

    await browse('repo');
    expect(api.choices.calls.at(-1)?.[0]).toEqual({ kind: 'github', field: 'repo', location: {}, connection: 'cnx_gh_work' });
    await chooseOption('acme/handbook');
    expect(q('[data-testid="source-where-repo"]')?.textContent).toContain('acme/handbook');

    // the folder tree: open docs, back to the top, open it again and choose the folder you are in
    await browse('folder');
    expect(api.choices.calls.at(-1)?.[0]).toEqual({ kind: 'github', field: 'folder', location: { repo: 'acme/handbook' }, connection: 'cnx_gh_work' });
    expect(choiceWords()).toEqual(['docs', 'src']);
    await click('[data-choice="docs"] [data-testid="source-choice-open"]');
    expect(api.choices.calls.at(-1)?.[0]).toMatchObject({ field: 'folder', parent: 'docs' });
    expect(choiceWords()).toEqual(['policies', 'old']);
    expect(q('[data-testid="source-choices"] nav')?.textContent).toContain('docs');
    await click('[data-testid="source-choices-top"]');
    expect(api.choices.calls.at(-1)?.[0]).not.toHaveProperty('parent');
    expect(choiceWords()).toEqual(['docs', 'src']);
    await click('[data-choice="docs"] [data-testid="source-choice-open"]');
    await click('[data-testid="source-choices-here"]');
    expect(q('[data-testid="source-where-folder"] [data-testid="source-where-chosen"]')?.textContent).toBe('docs');

    await next();
    expect(problem()).toBe('');
    const name = q<HTMLInputElement>('[data-testid="source-name"] input');
    if (name !== null) { name.value = 'Handbook'; name.dispatchEvent(new Event('input')); }
    await flushPromises();
    for (let i = 0; i < 4; i += 1) { await next(); }
    expect(q('[data-testid="source-start"]')).not.toBeNull();
    expect(q('[data-testid="source-pick"]')).toBeNull();
    await click('[data-testid="source-preview"]');
    expect(api.add.calls[0]?.[0]).toMatchObject({ kind: 'github', name: 'Handbook', location: { repo: 'acme/handbook', folder: 'docs' }, connection: 'cnx_gh_work' });
    expect(api.sync.calls.at(-1)?.[0]).toEqual({ source: 'csr_new1', dryRun: true });
    await click('[data-testid="source-begin"]');
    expect(wrapper.emitted('start')?.[0]?.[1]).toEqual({ kind: 'hub' });
    wrapper.unmount();
  });

  it('won\'t go on until the required fields are filled; the only sign-in is chosen for the person', async () => {
    const state = new SourcesDouble(false);
    state.connections = [githubConnection()];
    const { wrapper } = await atWhere(state);
    expect(checked()).toBe('cnx_gh_ada');
    // no repository yet
    await next();
    expect(problem()).toBe('Fill in Repository.');
    expect(q('[data-testid="source-where"]')).not.toBeNull();
    const branch = q<HTMLInputElement>('[data-testid="source-where-branch"] input');
    if (branch !== null) { branch.value = 'main'; branch.dispatchEvent(new Event('input')); }
    await browse('repo');
    await chooseOption('acme/site');
    await next();
    expect(problem()).toBe('');
    expect(q('[data-testid="source-name"]')).not.toBeNull();
    wrapper.unmount();
  });

  it('starts a sign-in in a new tab that comes back to the app, and picks it up when this tab gets focus', async () => {
    // a real tab of the test browser, which the sign-in opens
    const tab = window.open('about:blank', '_blank');
    if (tab === null) { throw new Error('the test browser opened no tab'); }
    // the test browser's opener is read only; a real browser's can be cut
    Object.defineProperty(tab, 'opener', { value: window, writable: true });
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    const state = new SourcesDouble(false);
    const { wrapper, signIn } = await atWhere(state);
    expect(document.body.textContent).toContain('haven’t signed in to GitHub');
    expect(q('[data-testid="source-signin-hub"]')?.textContent).toContain('Use this hub’s GitHub app');
    expect(document.body.textContent).toContain('sealed, so only this hub can read it');
    await click('[data-testid="source-signin-fnloom"]');
    expect(signIn.connectSource.calls).toEqual([[{ kind: 'github', returnTo: RETURN_TO, via: 'fnloom' }]]);
    expect(open).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=fake', '_blank');
    expect(tab.opener).toBe(null);
    expect(q('[data-testid="source-signin-waiting"]')).not.toBeNull();

    // the sign-in finished in the other tab
    state.connections = [githubConnection('cnx_gh_new', 'ada-codes')];
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(checked()).toBe('cnx_gh_new');
    expect(q('[data-testid="source-signin-waiting"]')).toBeNull();

    // a blocked new tab: this tab goes instead (another account, now that there is one)
    open.mockReturnValue(null);
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    expect(q('[data-testid="source-signin-hub"]')).toBeNull();
    await click('[data-testid="source-add-account"]');
    await click('[data-testid="source-signin-hub"]');
    expect(signIn.connectSource.calls.at(-1)?.[0]).toEqual({ kind: 'github', returnTo: RETURN_TO, via: 'hub' });
    expect(assign).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=fake');
    wrapper.unmount();
  });

  it('signs in with a pasted token and a self-hosted server\'s address, and chooses it', async () => {
    const { wrapper, signIn } = await atWhere(new SourcesDouble(false));
    expect(q('[data-testid="source-token"] summary')?.textContent).toBe('Paste a token instead');
    await click('[data-testid="source-token-use"]');
    expect(document.body.textContent).toContain('Paste the token.');
    const token = q<HTMLInputElement>('[data-testid="source-token-value"] input');
    expect(token?.type).toBe('password');
    if (token !== null) { token.value = 'ghp_secret'; token.dispatchEvent(new Event('input')); }
    const server = q<HTMLInputElement>('[data-testid="source-token-server"] input');
    if (server !== null) { server.value = 'git.example.com'; server.dispatchEvent(new Event('input')); }
    await click('[data-testid="source-token-use"]');
    expect(document.body.textContent).toContain('starts with https://');
    expect(signIn.connectToken.calls).toEqual([]);
    if (server !== null) { server.value = 'https://git.example.com'; server.dispatchEvent(new Event('input')); }
    await click('[data-testid="source-token-use"]');
    expect(signIn.connectToken.calls).toEqual([[{ kind: 'github', token: 'ghp_secret', baseUrl: 'https://git.example.com' }]]);
    expect(checked()).toBe('cnx_token1');
    expect(q('[data-testid="source-connections"]')?.textContent).toContain('A pasted token for https://git.example.com');
    wrapper.unmount();
  });

  it('shows a choice that is a page to open (the Drive picker) as a link, and asks for the choices again when the tab comes back', async () => {
    const state = new SourcesDouble(false);
    state.connections = [githubConnection('cnx_gh_ada', 'ada-codes')];
    const { wrapper, api } = await atWhere(state);
    let picked = false;
    api.choices = fakeCaller<'sourceChoices'>(() => Promise.resolve([
      { value: 'pick', label: 'Pick files in Google Drive', hint: 'Opens fnloom.com', link: 'https://fnloom.com/api/connect/google/pick?login_hint=ada%40example.com' },
      { value: 'bad', label: 'Not https', link: 'javascript:alert(1)' },
      ...(picked ? [{ value: 'file-1', label: 'Plan.docx' }] : []),
    ]));
    await browse('repo');
    const link = q<HTMLAnchorElement>('[data-testid="source-choice-link"]');
    expect(link?.getAttribute('href')).toBe('https://fnloom.com/api/connect/google/pick?login_hint=ada%40example.com');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toContain('noopener');
    // a link that isn't a web address is never shown, and never as a value to choose
    expect(document.body.textContent).not.toContain('Not https');
    expect(choiceWords()).toEqual([]);
    link?.addEventListener('click', (event) => { event.preventDefault(); });
    link?.click();
    picked = true;
    const before = api.choices.calls.length;
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(api.choices.calls.length).toBe(before + 1);
    expect(choiceWords()).toEqual(['Plan.docx']);
    wrapper.unmount();
  });

  it('asks to sign in again when the service says the sign-in must be made again', async () => {
    const state = new SourcesDouble(false);
    state.connections = [githubConnection()];
    const { wrapper, api } = await atWhere(state);
    api.choices = failingCaller<'sourceChoices'>(new ApiError(409, CONNECTION_NEEDED, 'sign in again'));
    expect(q('[data-testid="source-signin-again"]')).toBeNull();
    await browse('repo');
    expect(q('[data-testid="source-signin-again"]')?.textContent).toContain('Sign in again');
    expect(q('[data-testid="source-choices-problem"]')?.textContent).toContain('made again');
    expect(q('[data-testid="source-signin-fnloom"]')).not.toBeNull();
    wrapper.unmount();
  });
});

describe('choosing from a list of values', () => {
  /** The step alone for fs, its location kept as the wizard keeps it. */
  async function fsWhere() {
    const fakes = fakeSources();
    let location: Record<string, string> = {};
    let follow = (_next: Record<string, string>): void => undefined;
    const wrapper = mount(SourceWhere, {
      props: { store: fakes.sources, info: FS_KIND, location, connection: '', 'onUpdate:location': (next: Record<string, string>) => { follow(next); } },
      attachTo: document.body,
    });
    follow = (next) => { location = next; void wrapper.setProps({ location }); };
    await flushPromises();
    return { ...fakes, wrapper, location: () => location };
  }
  const cards = (): HTMLLabelElement[] => [...document.querySelectorAll<HTMLLabelElement>('[data-testid="source-choice"]')];

  it('shows the instances as radio cards at once, a name and what it is on each, the chosen one marked', async () => {
    const { api, wrapper, location } = await fsWhere();
    // nothing to type: the instance list opens by itself
    expect(api.choices.calls.at(-1)?.[0]).toMatchObject({ kind: 'fs', field: 'instance' });
    const list = q('[data-testid="source-where-instance"] [data-testid="source-choice-list"]');
    expect(list?.getAttribute('role')).toBe('radiogroup');
    expect(list?.getAttribute('aria-label')).toBe('Choose the instance');
    expect(cards().map((one) => one.querySelector('.name')?.textContent)).toEqual(['main', 'sandbox']);
    expect(cards()[0]?.querySelector('.about')?.textContent).toBe('On BagEnd, roots: "GitHub" E:/GitHub (writable).');
    expect(cards().every((one) => one.querySelector('input')?.type === 'radio')).toBe(true);
    expect(q('[data-testid="source-where-instance"] [data-testid="source-where-chosen"]')).toBeNull();
    // choosing one marks it and keeps the list open (arrow keys move through it); Done closes it
    const sandbox = cards()[1]?.querySelector('input');
    if (sandbox) { sandbox.checked = true; sandbox.dispatchEvent(new Event('change')); }
    await flushPromises();
    expect(location()).toEqual({ instance: 'sandbox' });
    expect(cards()[1]?.classList.contains('on')).toBe(true);
    expect(cards()[0]?.classList.contains('on')).toBe(false);
    expect(q<HTMLInputElement>('[data-choice="sandbox"] input')?.checked).toBe(true);
    expect(q('[data-testid="source-choices-done"]')?.textContent.trim()).toBe('Done');
    await click('[data-testid="source-choices-done"]');
    expect(q('[data-testid="source-choice-list"]')).toBeNull();
    expect(q('[data-testid="source-where-instance"] [data-testid="source-where-chosen"]')?.textContent).toBe('sandbox');
    expect(q('[data-testid="source-where-instance"] [data-testid="source-browse"]')?.textContent.trim()).toBe('Change…');
    wrapper.unmount();
  });

  it('ticks and unticks values of a field that takes several, as checkboxes', async () => {
    const { wrapper, location } = await fsWhere();
    const main = cards()[0]?.querySelector('input');
    if (main) { main.checked = true; main.dispatchEvent(new Event('change')); }
    await flushPromises();
    await click('[data-testid="source-where-folders"] [data-testid="source-browse"]');
    // the instance list closed when the folders opened
    expect(q('[data-testid="source-where-instance"] [data-testid="source-choice-list"]')).toBeNull();
    const list = q('[data-testid="source-where-folders"] [data-testid="source-choice-list"]');
    expect(list?.getAttribute('role')).toBe('group');
    const tick = (value: string): void => {
      const box = q<HTMLInputElement>(`[data-choice="${value}"] input`);
      if (box) { box.checked = !box.checked; box.dispatchEvent(new Event('change')); }
    };
    expect(q<HTMLInputElement>('[data-choice="Notes"] input')?.type).toBe('checkbox');
    tick('Notes');
    await flushPromises();
    tick('GitHub');
    await flushPromises();
    expect(location()).toEqual({ instance: 'main', folders: 'Notes\nGitHub' });
    expect(q('[data-choice="Notes"] .card')?.classList.contains('on')).toBe(true);
    tick('Notes');
    await flushPromises();
    expect(location()).toEqual({ instance: 'main', folders: 'GitHub' });
    expect(q('[data-choice="GitHub"] [data-testid="source-choice-open"]')).not.toBeNull();
    wrapper.unmount();
  });
});

describe('a source paused for its sign-in', () => {
  it('says it needs signing in again, opens the wizard on the sign-in, and resumes once saved', async () => {
    const state = new SourcesDouble(false);
    const id = IDS.contextSource.parse('csr_gh');
    state.sources = [sourceRecord({
      id, name: 'Handbook', kind: 'github', location: { repo: 'acme/handbook' }, connection: 'cnx_gh_old', state: 'paused', paused: { why: 'connection', by: IDS.actor.parse('act_ada'), at: 1 },
    })];
    state.connections = [githubConnection('cnx_gh_old', 'ada-codes', { status: 'expired' }), githubConnection('cnx_gh_new', 'ada-codes')];
    const fakes = fakeSources(state);
    fakes.sources.kinds.set(KINDS);
    const { stores } = fakeStores({ signedIn: true, sources: fakes });
    const wrapper = mount(SourceDetail, { props: { store: fakes.sources, id }, attachTo: document.body, global: { provide: { [STORES]: stores } } });
    await flushPromises();
    expect(q('[data-testid="source-paused"]')?.textContent).toContain('Needs you to sign in again');
    expect(q('[data-testid="source-sync-hub"]')?.textContent).toContain('Sync now');
    await click('[data-testid="source-reconnect"]');
    expect(q('[data-testid="source-where"]')).not.toBeNull();
    expect(q('[data-testid="source-signin-again"]')).not.toBeNull();
    expect(checked()).toBe('cnx_gh_old');
    expect(q('[data-connection="cnx_gh_old"]')?.textContent).toContain('Needs signing in again');
    const fresh = q<HTMLInputElement>('[data-connection="cnx_gh_new"] input');
    if (fresh !== null) { fresh.checked = true; fresh.dispatchEvent(new Event('change')); }
    await flushPromises();
    await click('[data-testid="source-save"]');
    expect(fakes.api.update.calls[0]?.[0]).toMatchObject({ id, connection: 'cnx_gh_new' });
    expect(fakes.api.update.calls[0]?.[0]).not.toHaveProperty('location');
    expect(fakes.api.pause.calls).toEqual([[{ source: id, paused: false }]]);
    expect(state.get(id).paused).toBeUndefined();
    wrapper.unmount();
  });
});
