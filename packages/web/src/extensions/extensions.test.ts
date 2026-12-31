import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, type Router } from 'vue-router';
import App from '../app/App.vue';
import { navEntries } from '../app/nav.ts';
import { createAppRouter } from '../app/router.ts';
import { ROUTES } from '../app/routes.ts';
import { adminNavGroups } from '../admin/logic/nav.ts';
import { STORES } from '../state/stores.ts';
import { sampleGroups } from '../context/test/owners.ts';
import { fakeStores, tokens } from '../test/fakes.ts';
import type { RegisterExtension, WebExtensionApi } from './api.ts';
import { CapabilitySet, PERSONAL_CAPABILITIES } from './capabilities.ts';
import ExtensionSlot from './ExtensionSlot.vue';
import GroupDialog from '../context/components/GroupDialog.vue';
import { CAPABILITIES_PATH, ExtensionsHost, LIST_FAILURE, type ExtensionsHostDeps } from './host.ts';
import { EXTENSIONS, useCapabilities } from './inject.ts';
import { extensionRouteName, Extensions } from './registry.ts';

const ORIGIN = 'http://hub.test';

/** A component that draws its name and the props it was given. */
const stub = (name: string) => defineComponent({
  inheritAttrs: false,
  setup: (_props, { attrs }) => () => h('div', { 'data-testid': `stub-${name}`, 'data-tab': typeof attrs['tab'] === 'string' ? attrs['tab'] : undefined }, name),
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A host over fake fetch and import: `bundles` maps a bundle's URL to its module (an Error makes the import fail). */
function host(options: { response?: () => Response | Promise<Response>; capabilities?: () => Response; bundles?: Record<string, unknown>; signedIn?: boolean } = {}) {
  const fakes = fakeStores({ signedIn: options.signedIn ?? true });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  const extensions = new Extensions();
  const log = vi.fn<ExtensionsHostDeps['log']>();
  const missing = () => new Response('', { status: 404 });
  const fetch = vi.fn<ExtensionsHostDeps['fetch']>(async (url) => (url.endsWith(CAPABILITIES_PATH) ? (options.capabilities ?? missing)() : (options.response ?? missing)()));
  const prepare = vi.fn(async () => undefined);
  const imported: string[] = [];
  const loader = new ExtensionsHost(extensions, router, {
    origin: ORIGIN, fetch, token: () => fakes.stores.session.accessToken.value,
    importer: async (url) => {
      imported.push(url);
      const found = options.bundles?.[url];
      if (found === undefined || found instanceof Error) { throw found ?? new Error(`no bundle at ${url}`); }
      return found;
    },
    prepare, stores: fakes.stores, hub: fakes.stores.pages.hub, log,
  });
  return { ...fakes, router, extensions, loader, log, fetch, prepare, imported };
}

/** A bundle module whose `register` is `register`. */
const bundle = (register: RegisterExtension) => ({ register });

describe('the registry', () => {
  it('orders each kind by order, then by when registered', () => {
    const extensions = new Extensions();
    const one = extensions.stage('one');
    one.addToSlot('settings.hub', { id: 'late', component: stub('late'), order: 5 });
    one.addToSlot('settings.hub', { id: 'first', component: stub('first') });
    one.addToSlot('settings.hub', { id: 'early', component: stub('early'), order: -1 });
    one.addSettingsSection({ id: 'b', label: 'B', description: '', component: stub('b') });
    one.addSettingsSection({ id: 'a', label: 'A', description: '', component: stub('a'), order: -1 });
    extensions.commit(one, () => false);
    const two = extensions.stage('two');
    two.addToSlot('settings.hub', { id: 'second', component: stub('second') });
    extensions.commit(two, () => false);
    expect(extensions.slot('settings.hub').map((entry) => entry.item.id)).toEqual(['early', 'first', 'second', 'late']);
    expect(extensions.settingsSections(true).map((entry) => entry.item.id)).toEqual(['a', 'b']);
    expect(extensions.names).toEqual(['one', 'two']);
  });

  it('refuses duplicate and malformed ids, unknown slots, and an extension registered twice', () => {
    const extensions = new Extensions();
    const staging = extensions.stage('one');
    staging.addPage({ id: 'audit', path: '/audit', title: 'Audit', component: stub('audit') });
    expect(() => { staging.addPage({ id: 'audit', path: '/audit-2', title: 'Audit', component: stub('audit') }); }).toThrow('registered twice');
    expect(() => { staging.addPage({ id: 'Audit Log', path: '/x', title: 'X', component: stub('x') }); }).toThrow('lower case');
    expect(() => { staging.addPage({ id: 'rel', path: 'relative', title: 'X', component: stub('x') }); }).toThrow('start with one /');
    expect(() => { staging.addPage({ id: 'api', path: '/extensions/mine', title: 'X', component: stub('x') }); }).toThrow('the hub answers itself');
    expect(() => { staging.addPage({ id: 'item', path: '/item/:id', title: 'X', component: stub('x'), nav: { label: 'Item' } }); }).toThrow('without required parameters');
    expect(() => { staging.addAdminPage({ id: 'abs', path: '/admin/abs', title: 'X', component: stub('x') }); }).toThrow('without a leading /');
    expect(() => { Reflect.apply(staging.addToSlot.bind(staging), undefined, ['nowhere', { id: 'x', component: stub('x') }]); }).toThrow('no slot');
    // the same id in two kinds is fine: each kind has its own route
    staging.addSettingsSection({ id: 'audit', label: 'Audit', description: '', component: stub('audit') });
    // and the same slot entry id in two slots
    staging.addToSlot('settings.hub', { id: 'card', component: stub('card') });
    staging.addToSlot('settings.account', { id: 'card', component: stub('card') });
    expect(() => { staging.addToSlot('settings.hub', { id: 'card', component: stub('card') }); }).toThrow('registered twice');
    extensions.commit(staging, () => false);
    expect(() => extensions.stage('one')).toThrow('already registered');
  });

  it('adds nothing from a bundle whose path clashes, within it or with the app', () => {
    const extensions = new Extensions();
    const twice = extensions.stage('one');
    twice.addPage({ id: 'a', path: '/same', title: 'A', component: stub('a') });
    twice.addPage({ id: 'b', path: '/same', title: 'B', component: stub('b') });
    twice.addToSlot('admin.top', { id: 'banner', component: stub('banner') });
    expect(() => extensions.commit(twice, () => false)).toThrow('registered twice');
    const taken = extensions.stage('two');
    taken.addSettingsSection({ id: 'hub', label: 'Hub', description: '', component: stub('hub') });
    expect(() => extensions.commit(taken, (path) => path === '/settings/hub')).toThrow('already a page');
    expect(extensions.slot('admin.top')).toEqual([]);
    expect(extensions.settingsSections(true)).toEqual([]);
    expect(extensions.names).toEqual([]);
  });

  it('leaves out what needs a capability that is off', () => {
    const extensions = new Extensions();
    extensions.report(new CapabilitySet([...PERSONAL_CAPABILITIES, 'audit.export']), []);
    const staging = extensions.stage('one');
    staging.addAdminPage({ id: 'audit', path: 'audit', title: 'Audit', component: stub('audit'), capability: 'audit.export', nav: { label: 'Audit' } });
    staging.addPeopleTab({ id: 'directory', label: 'Directory', component: stub('directory'), capability: 'scim.provision' });
    const routes = extensions.commit(staging, () => false);
    expect(routes.map((route) => route.record.name)).toEqual([extensionRouteName('one', 'admin', 'audit')]);
    expect(extensions.peopleTabs()).toEqual([]);
  });

  it('puts admin pages in the group they name, or a group of their own, and keeps People current on its tabs', () => {
    const extensions = new Extensions();
    const staging = extensions.stage('one');
    staging.addAdminPage({ id: 'audit', path: 'audit', title: 'Audit', component: stub('audit'), nav: { label: 'Audit', icon: 'book', group: 'rules' } });
    staging.addAdminPage({ id: 'licenses', path: 'licenses', title: 'Licenses', component: stub('l'), nav: { label: 'Licenses', icon: 'not-an-icon' } });
    // a group this app doesn't have (a bundle built against another version)
    Reflect.apply(staging.addAdminPage.bind(staging), undefined, [{ id: 'odd', path: 'odd', title: 'Odd', component: stub('o'), nav: { label: 'Odd', group: 'nope' } }]);
    staging.addPeopleTab({ id: 'directory', label: 'Directory', component: stub('directory') });
    extensions.commit(staging, () => false);
    const route = { name: extensionRouteName('one', 'admin', 'audit') };
    const groups = adminNavGroups(route, {}, [], extensions.adminNav(route));
    const rules = groups.find((group) => group.id === 'rules');
    expect(rules?.entries.map((entry) => entry.label)).toEqual(['Policies', 'Actor settings', 'Chat settings', 'Vault', 'Audit']);
    expect(rules?.active).toBe(true);
    expect(groups.slice(-2).map((group) => [group.label, group.icon])).toEqual([['Licenses', 'layers'], ['Odd', 'layers']]);
    const onTab = { name: extensionRouteName('one', 'people', 'directory') };
    expect(adminNavGroups(onTab, {}, [], extensions.adminNav(onTab)).find((group) => group.id === 'people')?.active).toBe(true);
  });

  it('shows People in the admin nav only once an extension adds a People tab, linking its first', () => {
    const none = new Extensions();
    const here = { name: ROUTES.systems };
    expect(adminNavGroups(here, {}, [], none.adminNav(here)).map((group) => group.id)).not.toContain('people');
    const one = new Extensions();
    const staging = one.stage('one');
    staging.addPeopleTab({ id: 'directory', label: 'Directory', component: stub('directory') });
    one.commit(staging, () => false);
    const people = adminNavGroups(here, {}, [], one.adminNav(here)).find((group) => group.id === 'people');
    expect(people?.entries.map((entry) => entry.id)).toEqual(['people']);
  });

  it('changes neither nav when nothing is registered', () => {
    const extensions = new Extensions();
    const route = { name: ROUTES.people };
    expect(adminNavGroups(route, { systems: 2 }, [], extensions.adminNav(route))).toEqual(adminNavGroups(route, { systems: 2 }));
    const user = fakeStores({ signedIn: true }).stores.session.user.value;
    expect(navEntries(route, user, { inbox: 1, admin: 2 }, [], [], extensions.nav())).toEqual(navEntries(route, user, { inbox: 1, admin: 2 }));
  });

  it('adds sidebar entries after the systems’ pages, admin-only ones for admins, and keeps Admin and Settings current on theirs', () => {
    const extensions = new Extensions();
    const staging = extensions.stage('one');
    staging.addPage({ id: 'reports', path: '/reports', title: 'Reports', component: stub('r'), nav: { label: 'Reports', icon: 'chart' } });
    staging.addPage({ id: 'secret', path: '/secret', title: 'Secret', component: stub('s'), nav: { label: 'Secret' }, admin: true });
    staging.addAdminPage({ id: 'audit', path: 'audit', title: 'Audit', component: stub('a') });
    staging.addSettingsSection({ id: 'privacy', label: 'Privacy', description: '', component: stub('p') });
    extensions.commit(staging, () => false);
    const { stores } = fakeStores({ signedIn: true });
    const admin = stores.session.user.value;
    const ids = (name: string, user = admin) => navEntries({ name }, user, { inbox: 0, admin: 0 }, [], [], extensions.nav());
    expect(ids('chat').map((entry) => entry.id)).toEqual(['chat', 'inbox', 'resources', 'context', 'extension-one-reports', 'extension-one-secret', 'data', 'my-fns', 'vault', 'admin', 'settings']);
    expect(ids('chat', admin === undefined ? undefined : { ...admin, role: 'member' }).map((entry) => entry.id)).not.toContain('extension-one-secret');
    expect(ids(extensionRouteName('one', 'page', 'reports')).find((entry) => entry.active)?.id).toBe('extension-one-reports');
    expect(ids(extensionRouteName('one', 'admin', 'audit')).find((entry) => entry.active)?.id).toBe('admin');
    expect(ids(extensionRouteName('one', 'settings', 'privacy')).find((entry) => entry.active)?.id).toBe('settings');
  });
});

describe('slots', () => {
  function slotted(extensions: Extensions | undefined, bind: Record<string, unknown> = {}) {
    return mount(defineComponent(() => () => h('div', { class: 'host' }, [h(ExtensionSlot, { name: 'people.page', bind })])), {
      global: extensions === undefined ? {} : { provide: { [EXTENSIONS]: extensions } },
    });
  }

  it('draws nothing when empty, with or without a registry', () => {
    for (const extensions of [undefined, new Extensions()]) {
      const wrapper = slotted(extensions);
      expect(wrapper.find('.host').element.children).toHaveLength(0);
      expect(wrapper.find('.host').text()).toBe('');
    }
  });

  it('draws each entry in order with the slot’s props, and follows the registry', async () => {
    const extensions = new Extensions();
    const one = extensions.stage('one');
    one.addToSlot('people.page', { id: 'b', component: stub('b'), order: 1 });
    one.addToSlot('people.page', { id: 'a', component: stub('a') });
    extensions.commit(one, () => false);
    const wrapper = slotted(extensions, { tab: 'groups' });
    expect(wrapper.findAll('[data-testid^=stub-]').map((node) => node.text())).toEqual(['a', 'b']);
    expect(wrapper.get('[data-testid=stub-a]').attributes('data-tab')).toBe('groups');
    const two = extensions.stage('two');
    two.addToSlot('people.page', { id: 'c', component: stub('c'), order: -1 });
    extensions.commit(two, () => false);
    await flushPromises();
    expect(wrapper.findAll('[data-testid^=stub-]').map((node) => node.text())).toEqual(['c', 'a', 'b']);
  });

  it('gives the Context group dialog’s slot the group', async () => {
    const extensions = new Extensions();
    const staging = extensions.stage('one');
    const seen = ref<unknown>();
    staging.addToSlot('context.group-dialog', {
      id: 'sharing', component: defineComponent({ props: ['group', 'parent'], setup: (props) => { seen.value = props['group']; return () => h('p', { 'data-testid': 'sharing' }, 'Sharing'); } }),
    });
    extensions.commit(staging, () => false);
    const group = sampleGroups().find((one) => one.id === 'grp_family');
    const wrapper = mount(GroupDialog, { attachTo: document.body, props: { open: true, group }, global: { provide: { [EXTENSIONS]: extensions } } });
    await flushPromises();
    expect(document.querySelector('[data-testid=sharing]')?.textContent).toBe('Sharing');
    expect(seen.value).toEqual(group);
    wrapper.unmount();
  });
});

describe('capabilities', () => {
  const Probe = defineComponent(() => {
    const capabilities = useCapabilities();
    const manage = capabilities.can('people.manage');
    return () => h('p', [manage.value ? 'many' : 'one', ` ${capabilities.seats} `, capabilities.list().join(',')]);
  });

  it('are the public build’s without extensions', () => {
    expect(mount(Probe).text()).toBe(`one 1 ${[...PERSONAL_CAPABILITIES].sort().join(',')}`);
    const set = new CapabilitySet(PERSONAL_CAPABILITIES);
    expect(set.has('store.sqlite')).toBe(true);
    expect(set.has('people.manage')).toBe(false);
    expect(set.all()).toBe(true);
    expect(set.any()).toBe(false);
    expect(set.any('people.manage', 'files.local')).toBe(true);
  });

  it('follow what the hub reports', async () => {
    const extensions = new Extensions();
    const wrapper = mount(Probe, { global: { provide: { [EXTENSIONS]: extensions } } });
    expect(wrapper.text()).toContain('one 1');
    extensions.report(new CapabilitySet(['people.manage', 'store.postgres'], 50), []);
    await flushPromises();
    expect(wrapper.text()).toBe('many 50 people.manage,store.postgres');
  });
});

describe('loading', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('treats a 404 as a hub without extensions', async () => {
    const { loader, extensions, fetch, prepare } = host();
    expect(await loader.load()).toBe('none');
    expect(fetch.mock.calls[0]?.[0]).toBe(`${ORIGIN}/api/extensions`);
    expect(JSON.stringify(fetch.mock.calls[0]?.[1]?.headers)).toContain('"authorization":"Bearer ');
    expect(extensions.capabilities.list()).toEqual([...PERSONAL_CAPABILITIES].sort());
    expect(extensions.failures).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('imports each bundle, registers it and adds its pages to the router', async () => {
    const register = vi.fn((api: WebExtensionApi) => {
      expect(api.extension).toEqual({ name: 'audit', version: '1.2.0' });
      expect(api.capabilities.has('audit.export')).toBe(true);
      // the app's own components, and a call for the extension's own endpoints
      expect(Object.keys(api.components)).toEqual(expect.arrayContaining(['Frame', 'Button', 'Dialog', 'Tabs', 'Card', 'Switch', 'Confirm']));
      expect(typeof api.call).toBe('function');
      api.addPage({ id: 'reports', path: '/reports', title: 'Reports', component: stub('reports'), nav: { label: 'Reports' } });
      api.addAdminPage({ id: 'log', path: 'audit', title: 'Audit', load: async () => ({ default: stub('audit') }), nav: { label: 'Audit', group: 'rules' } });
      api.addSettingsSection({ id: 'privacy', label: 'Privacy', description: 'Yours.', component: stub('privacy') });
      api.addPeopleTab({ id: 'directory', label: 'Directory', component: stub('directory') });
    });
    const { loader, router, extensions, prepare, imported } = host({
      response: () => json([{ name: 'audit', version: '1.2.0', webBundle: '/extensions/audit/web.js', capabilities: ['audit.export'] }, { name: 'quiet', version: '1.0.0' }]),
      bundles: { [`${ORIGIN}/extensions/audit/web.js`]: bundle(register) },
    });
    expect(await loader.load()).toBe('loaded');
    expect(imported).toEqual([`${ORIGIN}/extensions/audit/web.js`]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledOnce();
    expect(extensions.capabilities.has('audit.export')).toBe(true);
    expect(extensions.capabilities.has('store.sqlite')).toBe(true);
    expect(router.resolve('/reports').name).toBe(extensionRouteName('audit', 'page', 'reports'));
    expect(router.resolve('/admin/audit').name).toBe(extensionRouteName('audit', 'admin', 'log'));
    expect(router.resolve('/admin/audit').matched[0]?.name).toBe(ROUTES.adminArea);
    expect(router.resolve('/admin/audit').meta.admin).toBe(true);
    expect(router.resolve('/settings/privacy').name).toBe(extensionRouteName('audit', 'settings', 'privacy'));
    expect(router.resolve('/admin/people/directory').name).toBe(extensionRouteName('audit', 'people', 'directory'));
    // the app's own addresses are unchanged
    expect(router.resolve('/settings/hub').name).toBe(ROUTES.settings);
    expect(router.resolve('/admin/people').name).toBe(ROUTES.people);
    expect(router.resolve('/admin').name).toBe(ROUTES.admin);
    // loading again loads nothing twice
    await loader.load();
    expect(register).toHaveBeenCalledOnce();
  });

  it('takes the hub’s whole capability set and notices when it sends them', async () => {
    const { loader, extensions } = host({
      response: () => json({ extensions: [], capabilities: ['people.manage', 'store.postgres'], seats: 25, notices: [{ level: 'warning', extension: 'audit', text: 'The license ends in 5 days.' }] }),
    });
    expect(await loader.load()).toBe('none');
    expect(extensions.capabilities.list()).toEqual(['people.manage', 'store.postgres']);
    expect(extensions.capabilities.seats).toBe(25);
    expect(extensions.notices).toEqual([{ level: 'warning', extension: 'audit', text: 'The license ends in 5 days.' }]);
  });

  it('reads the hub’s whole capability set when signed in, before bundles register', async () => {
    let seen: readonly string[] = [];
    const { loader, extensions, fetch } = host({
      response: () => json([{ name: 'one', version: '1', webBundle: '/b/one.js', capabilities: ['audit.export'] }]),
      capabilities: () => json({ capabilities: ['audit.export', 'people.manage', 'store.sqlite'], seats: 10, notices: [{ level: 'error', extension: 'one', text: 'The license failed its check.' }] }),
      bundles: { [`${ORIGIN}/b/one.js`]: bundle((api) => { seen = api.capabilities.list(); }) },
    });
    await loader.load();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/api/extensions`, `${ORIGIN}/api/hubCapabilities`]);
    expect(seen).toEqual(['audit.export', 'people.manage', 'store.sqlite']);
    expect(extensions.capabilities.seats).toBe(10);
    expect(extensions.notices.map((notice) => notice.text)).toEqual(['The license failed its check.']);
    // signed out, only the list is read, and its union stands
    const out = host({ signedIn: false, response: () => json([{ name: 'one', version: '1', capabilities: ['audit.export'] }]) });
    await out.loader.load();
    expect(out.fetch).toHaveBeenCalledOnce();
    expect(out.extensions.capabilities.list()).toEqual([...PERSONAL_CAPABILITIES, 'audit.export'].sort());
  });

  it('never imports a bundle from another address, however its URL is written', async () => {
    const elsewhere = ['https://cdn.example/x.js', '//cdn.example/y.js', 'http://hub.example.evil/z.js', `${ORIGIN.replace('http:', 'https:')}/b/w.js`];
    const page = (id: string) => bundle((api) => { api.addPage({ id, path: `/${id}`, title: id, component: stub(id) }); });
    const { loader, router, extensions, imported } = host({
      response: () => json(elsewhere.map((webBundle, index) => ({ name: `far-${index}`, version: '1', webBundle }))),
      bundles: Object.fromEntries(elsewhere.map((url, index) => [url, page(`far${index}`)])),
    });
    expect(await loader.load()).toBe('loaded');
    expect(imported).toEqual([]);
    expect(extensions.failures.map((failure) => failure.problem.includes('isn\'t on the hub\'s address'))).toEqual(elsewhere.map(() => true));
    expect(router.resolve('/far0').name).toBe(ROUTES.notFound);
  });

  it('keeps going when one bundle fails, adding nothing of it', async () => {
    const { loader, router, extensions, log } = host({
      response: () => json([
        { name: 'broken', version: '1', webBundle: '/b/broken.js' },
        { name: 'empty', version: '1', webBundle: '/b/empty.js' },
        { name: 'throws', version: '1', webBundle: '/b/throws.js' },
        { name: 'clash', version: '1', webBundle: '/b/clash.js' },
        { name: 'elsewhere', version: '1', webBundle: 'https://cdn.example/x.js' },
        { name: 'good', version: '1', webBundle: '/b/good.js' },
      ]),
      bundles: {
        [`${ORIGIN}/b/broken.js`]: new Error('Failed to fetch dynamically imported module'),
        [`${ORIGIN}/b/empty.js`]: { something: 1 },
        [`${ORIGIN}/b/throws.js`]: bundle((api) => { api.addPage({ id: 'half', path: '/half', title: 'Half', component: stub('half') }); throw new Error('boom'); }),
        [`${ORIGIN}/b/clash.js`]: bundle((api) => { api.addPage({ id: 'chat', path: '/chat/mine', title: 'Mine', component: stub('mine') }); }),
        [`${ORIGIN}/b/good.js`]: { default: (api: WebExtensionApi) => { api.addPage({ id: 'fine', path: '/fine', title: 'Fine', component: stub('fine') }); } },
      },
    });
    expect(await loader.load()).toBe('loaded');
    expect(extensions.failures.map((failure) => failure.extension)).toEqual(['broken', 'empty', 'throws', 'clash', 'elsewhere']);
    expect(extensions.failures.find((failure) => failure.extension === 'clash')?.problem).toContain('/chat/mine is already a page');
    expect(extensions.failures.find((failure) => failure.extension === 'elsewhere')?.problem).toContain('isn\'t on the hub\'s address');
    expect(log).toHaveBeenCalledTimes(5);
    expect(router.resolve('/half').name).toBe(ROUTES.notFound);
    expect(router.resolve('/chat/mine').name).toBe(ROUTES.session);
    expect(router.resolve('/fine').name).toBe(extensionRouteName('good', 'page', 'fine'));
    expect(extensions.names).toEqual(['good']);
  });

  it('says so to admins when the list can’t be read, and starts as without extensions', async () => {
    const bad = host({ response: () => json({ nope: true }) });
    expect(await bad.loader.load()).toBe('unavailable');
    expect(bad.extensions.failures.map((failure) => failure.extension)).toEqual([LIST_FAILURE]);
    expect(bad.extensions.capabilities.list()).toEqual([...PERSONAL_CAPABILITIES].sort());
    const down = host({ response: () => { throw new TypeError('Failed to fetch'); } });
    expect(await down.loader.load()).toBe('unavailable');
    expect(down.log).toHaveBeenCalledOnce();
    const error = host({ response: () => new Response('', { status: 500 }) });
    expect(await error.loader.load()).toBe('unavailable');
  });

  it('asks again once someone signs in when the hub wanted a signed-in person', async () => {
    let signedIn = false;
    const { loader, stores, fetch, router } = host({
      signedIn: false,
      response: () => (signedIn ? json([{ name: 'one', version: '1', webBundle: '/b/one.js' }]) : new Response('', { status: 401 })),
      bundles: { [`${ORIGIN}/b/one.js`]: bundle((api) => { api.addPage({ id: 'page', path: '/one', title: 'One', component: stub('one') }); }) },
    });
    loader.followSignIn(stores.session.signedIn);
    expect(await loader.load()).toBe('unauthorized');
    expect(fetch.mock.calls[0]?.[1]).toEqual({ headers: { accept: 'application/json' } });
    signedIn = true;
    stores.session.keep(tokens());
    await vi.waitFor(() => { expect(loader.last).toBe('loaded'); });
    expect(router.resolve('/one').name).toBe(extensionRouteName('one', 'page', 'page'));
  });

  it('opens an address of a page that arrives late', async () => {
    const { loader, router } = host({
      response: () => json([{ name: 'one', version: '1', webBundle: '/b/one.js' }]),
      bundles: { [`${ORIGIN}/b/one.js`]: bundle((api) => { api.addPage({ id: 'page', path: '/late', title: 'Late', component: stub('late') }); }) },
    });
    await router.push('/late');
    expect(router.currentRoute.value.name).toBe(ROUTES.notFound);
    await loader.load();
    expect(router.currentRoute.value.name).toBe(extensionRouteName('one', 'page', 'page'));
  });

  it('starts the app anyway when the list is slow', async () => {
    const { loader } = host({ response: () => new Promise<Response>(() => undefined) });
    expect(await loader.loadWithin(5)).toBe('late');
  });
});

describe('the app', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  async function start(path: string, extensions: Extensions | undefined, router?: Router) {
    const fakes = fakeStores({ signedIn: true });
    const appRouter = router ?? createAppRouter(fakes.stores.session, createMemoryHistory());
    await appRouter.push(path);
    await appRouter.isReady();
    const provide = { [STORES]: fakes.stores, ...(extensions === undefined ? {} : { [EXTENSIONS]: extensions }) };
    const app = mount(App, { attachTo: document.body, global: { plugins: [appRouter], provide } });
    await flushPromises();
    return { app, router: appRouter, ...fakes };
  }

  /** The page's markup without Vue's empty placeholders, the ids made fresh on each mount, and times read from the clock. */
  const markup = (html: string) => html.replace(/<!--[^>]*-->/g, '').replace(/ (aria-controls|aria-labelledby|aria-describedby|id|for)="[^"]*"/g, '')
    .replace(/title="[A-Z][a-z]{2} \d{1,2}, \d{4}, [^"]*"/g, 'title="time"');

  it('draws exactly as before with no extensions', async () => {
    for (const path of ['/chat', '/settings/hub', '/settings/account', '/admin/people', '/admin/systems']) {
      const without = await start(path, undefined);
      const html = markup(without.app.html());
      without.app.unmount();
      document.body.innerHTML = '';
      const { loader, router, extensions } = host();
      await loader.load();
      const withNone = await start(path, extensions, router);
      expect(markup(withNone.app.html())).toBe(html);
      expect(withNone.app.find('[data-testid=extension-notices]').exists()).toBe(false);
      withNone.app.unmount();
      document.body.innerHTML = '';
    }
  // ten whole-app mounts over five pages each loaded on first visit: 9 s on a cold local run, past the default 20 s on a
  // fresh CI checkout with every core busy
  }, 60_000);

  it('shows what an extension adds: a sidebar page, a Settings section, a People tab, an admin page and slot components', async () => {
    const { loader, router, extensions } = host({
      response: () => json([{ name: 'acme', version: '1', webBundle: '/b/acme.js' }]),
      bundles: {
        [`${ORIGIN}/b/acme.js`]: bundle((api) => {
          api.addPage({ id: 'reports', path: '/reports', title: 'Reports', component: stub('reports'), nav: { label: 'Reports', icon: 'chart' } });
          api.addSettingsSection({ id: 'privacy', label: 'Privacy', description: 'These apply to you.', component: stub('privacy') });
          api.addPeopleTab({ id: 'directory', label: 'Directory', component: stub('directory') });
          api.addAdminPage({ id: 'audit', path: 'audit', title: 'Audit', component: stub('audit'), nav: { label: 'Audit', icon: 'book', group: 'rules' } });
          api.addToSlot('settings.hub', { id: 'card', component: stub('hub-card') });
          api.addToSlot('admin.top', { id: 'banner', component: stub('admin-banner') });
        }),
      },
    });
    await loader.load();
    const { app } = await start('/settings/appearance', extensions, router);
    expect(app.find('[data-testid=stub-reports]').exists()).toBe(false);
    expect(app.text()).toContain('Reports');
    const tabs = () => app.findAll('[role="tab"]').map((tab) => tab.text());
    expect(tabs()).toEqual(['Appearance', 'App', 'Notifications', 'Account', 'Connections', 'Hub', 'Updates', 'License', 'Privacy']);
    await app.findAll('[role="tab"]')[8]?.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/settings/privacy');
    expect(app.find('[data-testid=stub-privacy]').exists()).toBe(true);
    expect(app.text()).toContain('These apply to you.');
    // back to one of the app's own sections from an extension's
    await app.findAll('[role="tab"]')[5]?.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/settings/hub');
    expect(app.find('[data-testid=stub-hub-card]').exists()).toBe(true);
    await router.push('/admin/people/directory');
    await flushPromises();
    expect(app.find('[data-testid=stub-directory]').exists()).toBe(true);
    expect(app.find('[data-testid=stub-admin-banner]').exists()).toBe(true);
    expect(app.get('[data-testid=admin-nav-people]').attributes('aria-current')).toBe('page');
    await router.push('/admin/audit');
    await flushPromises();
    expect(app.find('[data-testid=stub-audit]').exists()).toBe(true);
    expect(app.get('[data-testid=admin-nav-extension-acme-audit]').attributes('aria-current')).toBe('page');
    await router.push('/reports');
    await flushPromises();
    expect(app.find('[data-testid=stub-reports]').exists()).toBe(true);
    app.unmount();
  });

  it('shows admins a bundle that failed, and the rest of the app works', async () => {
    const { loader, router, extensions } = host({
      response: () => json([{ name: 'acme', version: '1', webBundle: '/b/acme.js' }]),
      bundles: { [`${ORIGIN}/b/acme.js`]: new Error('network down') },
    });
    await loader.load();
    const { app } = await start('/admin/systems', extensions, router);
    expect(app.get('[data-testid=extension-notices]').text()).toContain('Couldn’t load the extension acme: network down');
    await router.push('/settings/appearance');
    await flushPromises();
    expect(app.findAll('[role="tab"]').map((tab) => tab.text())).toEqual(['Appearance', 'App', 'Notifications', 'Account', 'Connections', 'Hub', 'Updates', 'License']);
    app.unmount();
  });
});
