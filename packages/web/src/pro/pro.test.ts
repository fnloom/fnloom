import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { adminNavGroups } from '../admin/logic/nav.ts';
import { ROUTES } from '../app/routes.ts';
import { CapabilitySet, PERSONAL_CAPABILITIES } from '../extensions/capabilities.ts';
import { EXTENSIONS } from '../extensions/inject.ts';
import { Extensions } from '../extensions/registry.ts';
import type { WebExtensionApi } from '../extensions/api.ts';
import { STORES } from '../state/stores.ts';
import SessionPeople from '../chat/components/SessionPeople.vue';
import { session } from '../chat/test/fakes.ts';
import { fakeStores } from '../test/fakes.ts';
import { EDITIONS, FEATURES } from './catalog.ts';
import { DISMISSED_KEY, resetDismissed } from './dismissed.ts';
import { isReal, missingFeatures, missingSourceKind, withPlaceholders } from './missing.ts';

const stub = (name: string) => defineComponent({ inheritAttrs: false, setup: () => () => h('div', { 'data-testid': `stub-${name}` }, name) });

/** An Extensions registry with what `register` adds, under these capabilities (the public build's plus `on`). */
function registry(register: (api: Pick<WebExtensionApi, 'addPeopleTab' | 'addAdminPage' | 'addSettingsSection'>) => void = () => undefined, on: readonly string[] = []): Extensions {
  const extensions = new Extensions();
  extensions.report(new CapabilitySet([...PERSONAL_CAPABILITIES, ...on]), []);
  const staging = extensions.stage('enterprise');
  register({
    addPeopleTab: (tab) => { staging.addPeopleTab(tab); },
    addAdminPage: (page) => { staging.addAdminPage(page); },
    addSettingsSection: (section) => { staging.addSettingsSection(section); },
  });
  extensions.commit(staging, () => false);
  return extensions;
}

/** What the fnloom Enterprise extension registers (its `index.ts`), with stand-in components. */
function enterprise(api: Pick<WebExtensionApi, 'addPeopleTab' | 'addAdminPage' | 'addSettingsSection'>): void {
  api.addPeopleTab({ id: 'users', label: 'People', icon: 'user', order: 0, capability: 'people.manage', component: stub('users') });
  api.addPeopleTab({ id: 'groups', label: 'Groups', icon: 'users', order: 1, capability: 'groups.manage', component: stub('groups') });
  api.addPeopleTab({ id: 'service-accounts', label: 'Service accounts', icon: 'cpu', order: 3, capability: 'people.service-accounts', component: stub('service-accounts') });
  api.addAdminPage({ id: 'model-policy', path: 'model-policy', title: 'Model policy', nav: { label: 'Model policy', icon: 'shield', group: 'models' }, component: stub('model-policy') });
  api.addAdminPage({ id: 'audit', path: 'audit', title: 'Audit log', capability: 'audit.export', nav: { label: 'Audit log', icon: 'book-open', group: 'activity' }, component: stub('audit') });
}

async function start(path: string, extensions: Extensions | undefined) {
  const fakes = fakeStores({ signedIn: true });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  for (const route of routesOf(extensions)) { router.addRoute(ROUTES.adminArea, route); }
  await router.push(path);
  await router.isReady();
  const provide = { [STORES]: fakes.stores, ...(extensions === undefined ? {} : { [EXTENSIONS]: extensions }) };
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide } });
  await flushPromises();
  return { app, router };
}

/** The admin routes an extension's admin pages and People tabs answer (what the host adds to the router). */
function routesOf(extensions: Extensions | undefined) {
  if (extensions === undefined) return [];
  return [
    ...extensions.adminPages().map((entry) => ({ path: entry.item.path, name: entry.routeName, component: entry.item.component ?? stub('x') })),
    ...extensions.peopleTabs().map((entry) => ({ path: `people/${entry.item.id}`, name: entry.routeName, component: () => import('../admin/views/PeopleView.vue') })),
  ];
}

/** The locked panels shown, by feature. */
const panels = (app: { findAll: (selector: string) => ReadonlyArray<{ attributes: (name: string) => string | undefined }> }) => app.findAll('[data-testid=pro-panel]').map((panel) => panel.attributes('data-feature'));

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  resetDismissed();
});

describe('the catalog', () => {
  it('has unique ids, a link for each edition, and words for every feature', () => {
    const ids = FEATURES.map((feature) => feature.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EDITIONS.pro.link).toBe('https://fnloom.com/pro');
    expect(EDITIONS.enterprise.link).toBe('https://fnloom.com/enterprise');
    for (const feature of FEATURES) {
      expect(feature.does.length).toBeGreaterThan(10);
      expect(feature.does).not.toMatch(/\btools?\b/i);
      expect(Object.keys(feature.real).length).toBeGreaterThan(0);
    }
    for (const id of FEATURES.flatMap((feature) => feature.with ?? [])) expect(ids).toContain(id);
  });

  it('counts every feature missing on a hub without extensions', () => {
    const none = new Extensions();
    expect(missingFeatures(none).map((feature) => feature.id)).toEqual(FEATURES.map((feature) => feature.id));
  });

  it('counts a feature real once an extension registers its page in the same slot, but not while its capability is off', () => {
    const off = registry(enterprise);
    const missingOff = missingFeatures(off).map((feature) => feature.id);
    // the extension is there, but its People tabs need capabilities that are off; Model policy needs none
    expect(missingOff).toContain('people');
    expect(missingOff).toContain('service-accounts');
    expect(missingOff).toContain('audit');
    expect(missingOff).not.toContain('model-policy');
    const on = registry(enterprise, ['people.manage', 'groups.manage', 'people.service-accounts', 'audit.export']);
    const missingOn = missingFeatures(on).map((feature) => feature.id);
    for (const id of ['people', 'service-accounts', 'model-policy', 'audit', 'budgets']) expect(missingOn).not.toContain(id);
    // what nobody registered stays missing
    expect(missingOn).toContain('usage-reports');
    expect(missingOn).toContain('sso');
  });

  it('locks each kind of context source in its edition: Google Drive and Dropbox in Pro, GitHub, GitLab and SharePoint in Enterprise', () => {
    const none = new Extensions();
    expect(missingSourceKind(none, 'zip')).toBeUndefined();
    expect(missingSourceKind(none, 'google-drive')?.edition).toBe('pro');
    expect(missingSourceKind(none, 'dropbox')?.edition).toBe('pro');
    expect(missingSourceKind(none, 'github')?.edition).toBe('enterprise');
    expect(missingSourceKind(none, 'gitlab')?.edition).toBe('enterprise');
    expect(missingSourceKind(none, 'sharepoint')?.edition).toBe('enterprise');
    expect(missingSourceKind(registry(undefined, ['context.sources']), 'google-drive')).toBeUndefined();
    expect(missingSourceKind(registry(undefined, ['context.sources']), 'github')?.edition).toBe('enterprise');
    expect(missingSourceKind(registry(undefined, ['context.sources']), 'gitlab')?.edition).toBe('enterprise');
    const editions = Object.fromEntries(FEATURES.map((feature) => [feature.id, feature.edition]));
    expect(editions).toMatchObject({ contributors: 'pro', chargeback: 'pro', 'permission-mirroring': 'pro', 'context-sources': 'pro', 'git-sources': 'enterprise' });
    const statuses = Object.fromEntries(FEATURES.map((feature) => [feature.id, feature.status]));
    expect(statuses).toMatchObject({ 'context-sources': 'available', 'git-sources': 'available', 'private-marketplace': 'available', 'update-policy': 'available', kubernetes: 'coming', 'usage-reports': 'available', chargeback: 'available', monitoring: 'available' });
    expect(editions['monitoring']).toBe('enterprise');
  });

  it('lists the tasks system\'s Enterprise parts, locked until their capabilities are on', () => {
    const remote = FEATURES.find((feature) => feature.id === 'remote-executors');
    const audit = FEATURES.find((feature) => feature.id === 'task-audit');
    expect(remote).toMatchObject({ name: 'Executors on other hubs', edition: 'enterprise', status: 'available', place: { kind: 'list' }, real: { capabilities: ['executors.remote'] } });
    expect(audit).toMatchObject({ name: 'Task changes in the audit log', edition: 'enterprise', status: 'available', place: { kind: 'list' }, real: { capabilities: ['audit.systems'] } });
    const missing = missingFeatures(new Extensions()).map((feature) => feature.id);
    expect(missing).toEqual(expect.arrayContaining(['remote-executors', 'task-audit']));
    // the audit log alone (Pro) doesn't bring task changes into it
    expect(missingFeatures(registry(undefined, ['audit.export'])).map((feature) => feature.id)).toContain('task-audit');
    const on = missingFeatures(registry(undefined, ['executors.remote', 'audit.systems'])).map((feature) => feature.id);
    expect(on).not.toContain('remote-executors');
    expect(on).not.toContain('task-audit');
  });

  it('lists email (Gmail and Outlook mail) in Pro, missing until the mail module turns on mail.connect', () => {
    const mail = FEATURES.find((feature) => feature.id === 'mail');
    if (mail === undefined) throw new Error('no mail feature');
    expect(mail).toMatchObject({ name: 'Email: Gmail and Outlook mail', edition: 'pro', status: 'available', place: { kind: 'list' }, real: { capabilities: ['mail.connect'] } });
    expect(mail.does).toMatch(/search, organize, draft and send/i);
    expect(mail.does).toMatch(/approval/);
    expect(missingFeatures(new Extensions()).map((feature) => feature.id)).toContain('mail');
    expect(isReal(mail, registry(undefined, ['mail.connect']))).toBe(true);
    // Pro's features come before Enterprise's in the list
    const editions = FEATURES.map((feature) => feature.edition);
    expect(editions.indexOf('enterprise')).toBeGreaterThan(FEATURES.indexOf(mail));
  });

  it('counts a capability or a bigger hub as real', () => {
    const sso = FEATURES.find((feature) => feature.id === 'sso');
    const more = FEATURES.find((feature) => feature.id === 'more-people');
    if (sso === undefined || more === undefined) throw new Error('missing features');
    expect(isReal(sso, registry(undefined, ['sso.oidc']))).toBe(true);
    const big = new Extensions();
    big.report(new CapabilitySet(PERSONAL_CAPABILITIES, 50), []);
    expect(isReal(more, big)).toBe(true);
    expect(isReal(more, new Extensions())).toBe(false);
  });
});

describe('the admin nav', () => {
  const here = { name: ROUTES.systems };
  const group = (extensions: Extensions, id: string) => adminNavGroups(here, {}, [], withPlaceholders(extensions.adminNav(here), here, extensions)).find((one) => one.id === id);

  it('has locked entries for the missing admin pages, tagged Pro, and People with its locked tabs', () => {
    const none = new Extensions();
    expect(group(none, 'models')?.entries.map((entry) => [entry.label, entry.tag])).toEqual([['Models', undefined], ['Budgets', undefined], ['Model policy', 'Pro']]);
    expect(group(none, 'activity')?.entries.map((entry) => entry.label)).toEqual(['Runs', 'Model calls', 'Workers', 'Audit log']);
    expect(group(none, 'people')?.entries.map((entry) => entry.id)).toEqual(['people']);
  });

  it('has the real pages instead once an extension brings them', () => {
    const on = registry(enterprise, ['people.manage', 'audit.export']);
    expect(group(on, 'models')?.entries.map((entry) => entry.id)).toEqual(['models', 'limits', 'extension-enterprise-model-policy']);
    expect(group(on, 'activity')?.entries.map((entry) => entry.id)).toEqual(['runs', 'model-calls', 'workers', 'extension-enterprise-audit']);
  });
});

describe('in the app', () => {
  it('shows the locked People tabs without the extension, and Pro’s link opens in a new tab', async () => {
    const { app } = await start('/admin/people', undefined);
    expect(app.findAll('[role="tab"]').map((tab) => tab.text())).toEqual(['People', 'Service accounts']);
    expect(panels(app)).toEqual(['people']);
    expect(app.text()).toContain('Invite your team');
    // what it lists with it
    expect(app.get('[data-testid=pro-also]').text()).toContain('Shared chats');
    const link = app.get('[data-testid=pro-panel] [data-testid=pro-link]');
    expect(link.attributes()).toMatchObject({ href: 'https://fnloom.com/pro', target: '_blank', rel: 'noopener noreferrer' });
    await app.findAll('[role="tab"]')[1]?.trigger('click');
    await flushPromises();
    expect(panels(app)).toEqual(['service-accounts']);
    app.unmount();
  });

  it('shows the real People tab in place of its locked one, and keeps the locked tabs whose capability is off', async () => {
    const extensions = registry(enterprise, ['people.manage', 'groups.manage']);
    const { app, router } = await start('/admin/people', extensions);
    expect(router.currentRoute.value.path).toBe('/admin/people/users');
    expect(app.find('[data-testid=stub-users]').exists()).toBe(true);
    expect(app.findAll('[role="tab"]').map((tab) => tab.text())).toEqual(['People', 'Groups', 'Service accounts']);
    expect(panels(app)).toEqual([]);
    await app.findAll('[role="tab"]')[2]?.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/admin/people?feature=service-accounts');
    expect(panels(app)).toEqual(['service-accounts']);
    app.unmount();
  });

  it('shows a locked admin page, and opens the real one once an extension brings it', async () => {
    const without = await start('/admin/pro/audit', undefined);
    expect(panels(without.app)).toEqual(['audit']);
    expect(without.app.get('[data-testid=admin-nav-pro-audit]').attributes('aria-current')).toBe('page');
    without.app.unmount();
    const off = await start('/admin/pro/audit', registry(enterprise));
    expect(panels(off.app)).toEqual(['audit']);
    off.app.unmount();
    const on = await start('/admin/pro/audit', registry(enterprise, ['audit.export']));
    expect(on.router.currentRoute.value.path).toBe('/admin/audit');
    expect(on.app.find('[data-testid=stub-audit]').exists()).toBe(true);
    expect(on.app.find('[data-testid=admin-nav-pro-audit]').exists()).toBe(false);
    on.app.unmount();
  });

  it('leaves a note on Budgets that stays closed once closed, and none when the feature is there', async () => {
    const first = await start('/admin/limits', undefined);
    expect(first.app.get('[data-testid=pro-note]').attributes('data-feature')).toBe('budgets');
    await first.app.get('[data-testid=pro-note-close]').trigger('click');
    expect(first.app.find('[data-testid=pro-note]').exists()).toBe(false);
    expect(JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]')).toEqual(['budgets']);
    first.app.unmount();
    resetDismissed();
    const again = await start('/admin/limits', undefined);
    expect(again.app.find('[data-testid=pro-note]').exists()).toBe(false);
    again.app.unmount();
    localStorage.clear();
    resetDismissed();
    const real = await start('/admin/limits', registry(enterprise, ['people.manage']));
    expect(real.app.find('[data-testid=pro-note]').exists()).toBe(false);
    real.app.unmount();
  });

  it('shows the notes on Model calls and Hub MCP, and still shows them when storage can’t be read', async () => {
    localStorage.setItem(DISMISSED_KEY, 'not json');
    const calls = await start('/admin/model-calls', undefined);
    expect(calls.app.get('[data-testid=pro-note]').attributes('data-feature')).toBe('usage-reports');
    // usage reports have shipped: the note says they come with fnloom Pro, not that they are coming
    expect(calls.app.get('[data-testid=pro-note]').text()).toContain('fnloom Pro');
    expect(calls.app.get('[data-testid=pro-note]').text()).not.toContain('Coming to fnloom Pro');
    calls.app.unmount();
    const mcps = await start('/admin/mcps', undefined);
    expect(mcps.app.get('[data-testid=pro-note]').attributes('data-feature')).toBe('mcp-sign-in');
    mcps.app.unmount();
  });

  it('lists every missing feature in Settings › Hub, by edition, and leaves out what an extension brings', async () => {
    const without = await start('/settings/hub', undefined);
    const list = without.app.get('[data-testid=pro-list]');
    expect(list.findAll('[data-feature]').map((row) => row.attributes('data-feature'))).toEqual(FEATURES.map((feature) => feature.id));
    expect(list.findAll('[data-testid=pro-link]').map((link) => link.attributes('href'))).toEqual(['https://fnloom.com/pro', 'https://fnloom.com/enterprise']);
    without.app.unmount();
    const withIt = await start('/settings/hub', registry(enterprise, ['people.manage', 'sharing.people']));
    const ids = withIt.app.get('[data-testid=pro-list]').findAll('[data-feature]').map((row) => row.attributes('data-feature'));
    expect(ids).not.toContain('people');
    expect(ids).not.toContain('sharing');
    expect(ids).toContain('sso');
    withIt.app.unmount();
  });

  it('locks no Context tab: Sources is built in, and only its cloud kinds are listed as Pro', async () => {
    const without = await start('/context?tab=sources', undefined);
    expect(without.app.findAll('[role="tab"]').map((tab) => tab.text())).toContain('All sources');
    expect(panels(without.app)).toEqual([]);
    without.app.unmount();
  });

  it('says in a chat’s People panel that sharing chats comes with fnloom Pro, until the hub shares with people', () => {
    const props = { participants: session().participants, nameOf: () => 'Me' };
    const without = mount(SessionPeople, { props });
    expect(without.get('[data-testid=pro-note]').attributes('data-feature')).toBe('sharing');
    expect(without.get('[data-testid=pro-note]').text()).toContain('Share this chat');
    expect(without.get('[data-testid=pro-link]').attributes('href')).toBe('https://fnloom.com/pro');
    without.unmount();
    const settings = mount(SessionPeople, { props: { ...props, proNote: false } });
    expect(settings.find('[data-testid=pro-note]').exists()).toBe(false);
    settings.unmount();
    const withIt = mount(SessionPeople, { props, global: { provide: { [EXTENSIONS]: registry(undefined, ['sharing.people']) } } });
    expect(withIt.find('[data-testid=pro-note]').exists()).toBe(false);
    withIt.unmount();
  });
});
