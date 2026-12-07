/**
 * The MCP servers admin page (moved here from the web app's admin): server config drafts with kept secrets, the
 * store's calls through the hub client (checked against the hub's own spec), a server's status and look, the form,
 * and the page itself moving between the list and one server's tabs.
 */
import { ACTION_MESSAGES_DEFAULTS, InstanceName, SystemName, InstanceView, SECRET_KEPT, type ActionTemplatesView, type ContextRecord, type Json } from '@fnloom/core';
import { ClientRuntime } from '@fnloom/sdk/client';
import { authCandidate, authDraft, instanceNameOf, withoutKept } from '@fnloom/sdk/client-ui';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MCP_SERVERS_PAGE, type McpServerStatus } from '../shared/index.ts';
import mcpClient from './index.ts';
import { countsText, mcpServerConfig, mcpServerDraft, mirrorPrefix, promptsOf, promptsQuery, serverLook, serverPath, serversAt } from './logic.ts';
import { actionDraft, actionLook, draftTemplates, messagesDraft, problemsByForm, readMessagesDraft, wordsInUse } from './messages.ts';
import McpServerForm from './McpServerForm.vue';
import { McpServersStore } from './state.ts';

afterEach(() => { document.body.innerHTML = ''; });
const linear = InstanceName.parse('linear');

/** A saved server config as the hub sends it: secrets kept. */
const SAVED: Json = {
  label: 'GitHub', transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-github'], env: SECRET_KEPT },
  auth: { kind: 'none' }, trusted: false, approval: 'writes', prompts: true, resources: false, maxTools: 50, timeout: 30_000,
};

const STATUS: McpServerStatus = { instance: linear, state: 'needs-auth', tools: 1, prompts: 2, resources: 0, degraded: [], leftOut: 0, checkedAt: 1 };
const VIEW = InstanceView.parse({
  system: 'mcp', instance: 'linear', description: '', status: 'connected', keyFingerprint: 'k', version: '1.0.0', manifestHash: 'h',
  config: { version: 1, setBy: 'act_ada', setAt: 1, value: { label: 'Linear', transport: { type: 'http', url: 'https://mcp.linear.app/mcp' }, auth: { kind: 'oauth', per: 'person' } } },
});

describe('remote service configs', () => {
  it('reads a saved MCP server with kept secrets and sends them back kept', () => {
    const draft = mcpServerDraft(SAVED);
    expect(draft).toMatchObject({ label: 'GitHub', transport: 'stdio', command: 'npx', args: ['-y', 'server-github'], envKept: true, resources: false, maxTools: '50', timeout: '30' });
    const checked = mcpServerConfig(draft);
    expect(checked.ok && checked.config['transport']).toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'server-github'], env: SECRET_KEPT });
    // replacing the environment sends the new values
    const replaced = mcpServerConfig({ ...draft, envKept: false, env: [{ name: 'GITHUB_TOKEN', value: 'ghp_1' }] });
    expect(replaced.ok && replaced.config['transport']).toMatchObject({ env: { GITHUB_TOKEN: 'ghp_1' } });
  });

  it('starts a new server from the schema defaults and says which fields are wrong, by path', () => {
    const draft = mcpServerDraft();
    expect(draft).toMatchObject({ transport: 'http', approval: 'writes', prompts: true, maxTools: '200', timeout: '120' });
    const checked = mcpServerConfig({ ...draft, url: 'not a url', timeout: 'soon' });
    expect(checked.ok).toBe(false);
    if (!checked.ok) { expect(Object.keys(checked.problems).sort()).toEqual(['label', 'timeout', 'transport.url']); }
  });

  it('keeps a shared token left blank, drops it for per-person, and replaces header values as a whole', () => {
    const kept = new Set(['auth.token', 'auth.values']);
    const bearer = authDraft({ kind: 'bearer', per: 'shared' }, kept);
    expect(authCandidate(bearer)).toEqual({ auth: { kind: 'bearer', per: 'shared' }, kept: ['auth.token'] });
    expect(authCandidate({ ...bearer, token: 'new' })).toEqual({ auth: { kind: 'bearer', per: 'shared', token: 'new' }, kept: [] });
    expect(authCandidate({ ...bearer, per: 'person' })).toEqual({ auth: { kind: 'bearer', per: 'person' }, kept: [] });
    const headers = authDraft({ kind: 'headers', per: 'shared', names: ['X-Api-Key'] }, kept);
    expect(authCandidate(headers)).toEqual({ auth: { kind: 'headers', per: 'shared', names: ['X-Api-Key'] }, kept: ['auth.values'] });
    const typed = { ...headers, kept: [], headers: [{ name: 'X-Api-Key', value: 'k1' }] };
    expect(authCandidate(typed).auth).toEqual({ kind: 'headers', per: 'shared', names: ['X-Api-Key'], values: { 'X-Api-Key': 'k1' } });
    const oauth = authDraft({ kind: 'oauth', per: 'person', scopes: ['read'], clientId: 'c1' }, new Set(['auth.clientSecret']));
    expect(authCandidate(oauth)).toEqual({ auth: { kind: 'oauth', per: 'person', scopes: ['read'], clientId: 'c1' }, kept: ['auth.clientSecret'] });
  });

  it('drops a kept secret from a config so its own schema reads it', () => {
    const saved: Json = { label: 'Linear', baseUrl: 'https://api.linear.app', auth: { kind: 'bearer', per: 'shared', token: SECRET_KEPT } };
    expect(withoutKept(saved, ['auth.token'])).not.toHaveProperty('auth.token');
  });

  it('makes instance names from labels, the mirror prefix from the instance, and reads the page path', () => {
    expect(instanceNameOf('Linear tickets!')).toBe('linear-tickets');
    expect(instanceNameOf('123')).toBeUndefined();
    expect(mirrorPrefix(InstanceName.parse('my-server'))).toBe('my_server_');
    expect(promptsQuery(linear).query.filters).toContainEqual({ field: 'name', op: 'contains', value: 'linear_' });
    expect(serversAt([])).toEqual({ kind: 'list' });
    expect(serversAt(['linear'])).toEqual({ kind: 'server', instance: 'linear', tab: 'overview' });
    expect(serversAt(['linear', 'tools'])).toEqual({ kind: 'server', instance: 'linear', tab: 'tools' });
    expect(serversAt(['linear', 'messages'])).toEqual({ kind: 'server', instance: 'linear', tab: 'messages' });
    expect(serversAt(['linear', 'nope'])).toEqual({ kind: 'missing' });
    expect(serversAt(['Not A Name'])).toEqual({ kind: 'missing' });
    expect(serverPath(linear)).toEqual(['linear']);
    expect(serverPath(linear, 'settings')).toEqual(['linear', 'settings']);
    const item = (name: string): ContextRecord => ({ name, decl: { name: name.split('/')[1] ?? name } }) as unknown as ContextRecord; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- only the name is read
    expect(promptsOf([item('mcp/linear_triage'), item('mcp/docs_find')], linear).map((p) => p.name)).toEqual(['mcp/linear_triage']);
  });
});

/** One action of the server, its messages written by the model (one dropped) and not edited. */
const ACTION: ActionTemplatesView = {
  fn: 'mcp/linear_create_issue', action: 'create_issue', fields: ['title', 'team'],
  record: {
    fn: 'mcp/linear_create_issue', hash: 'h1', system: SystemName.parse('mcp'), instance: linear, action: 'create_issue', model: 'small-model', createdAt: 1, updatedAt: 1,
    written: { active: { one: 'Creating {args.title}…', many: 'Creating {n} issues…' }, retry: {}, done: { one: 'Created {args.title}' }, failed: {} },
    dropped: [{ phase: 'failed', form: 'one', template: 'Could not file {args.nope}', problem: '{args.nope}: the action has no input field nope.' }],
  },
};

/** The hub as the store sees it: one server, its status, its tools and prompts, and what adding, saving and removing answer. */
function world(status: () => unknown = () => STATUS) {
  return fakeHub({
    actionMessages: () => ({ value: ACTION_MESSAGES_DEFAULTS }),
    setActionMessages: (body) => ({ value: z.object({ value: z.unknown() }).parse(body).value, updatedAt: 2 }),
    actionTemplates: () => [ACTION],
    editActionTemplates: (body) => {
      const templates = z.object({ templates: z.record(z.string(), z.record(z.string(), z.string())) }).parse(body).templates;
      if (JSON.stringify(templates).includes('{args.nope}')) {
        return { view: ACTION, problems: [{ phase: 'active', form: 'one', template: 'Making {args.nope}', problem: '{args.nope}: the action has no input field nope.' }] };
      }
      return { view: { ...ACTION, record: { ...ACTION.record, edited: templates, editedBy: 'act_ada' } }, problems: [] };
    },
    resetActionTemplates: () => ACTION,
    rewriteActionTemplates: () => ACTION,
    instances: () => [VIEW],
    readFn: () => status(),
    system: () => { throw new Error('not asked'); },
    systemFns: () => [],
    query: () => ({ items: [], cursor: undefined }),
    addInstance: (body) => ({ system: 'mcp', instance: z.object({ instance: z.string() }).parse(body).instance }),
    configureSystem: () => ({ version: 2 }),
    removeInstance: () => ({ ok: true }),
  });
}

describe('MCP servers store', () => {
  it('reads each server status, and says plainly when it cannot', async () => {
    const { hub, calls } = world();
    const store = new McpServersStore(hub);
    await store.load();
    expect(calls['readFn']?.[0]).toEqual({ fn: 'mcp/server_status', args: { instance: 'linear' } });
    expect(store.statusOf(linear)?.state).toBe('needs-auth');
    expect(serverLook('connected', store.statuses.value.get(linear)).word).toBe('Needs sign-in');
    expect(countsText(STATUS)).toBe('1 tool · 2 prompts · 0 resources');

    const failing = new McpServersStore(world(() => { throw new Error('boom'); }).hub);
    await failing.readStatus(linear);
    expect(serverLook('connected', failing.statuses.value.get(linear)).word).toBe('Status unknown');
    expect(serverLook('disconnected', undefined).word).toBe('Offline');
    expect(serverLook('connected', undefined).word).toBe('Connecting');
    const odd = new McpServersStore(world(() => ({ nope: true })).hub);
    await odd.readStatus(linear);
    expect(odd.statuses.value.get(linear)).toEqual({ problem: 'Its status came back in a shape this page does not know.' });
  });

  it('adds a server as an instance of the mcp system, saves its config and removes it', async () => {
    const { hub, calls } = world();
    const store = new McpServersStore(hub);
    const checked = mcpServerConfig({ ...mcpServerDraft(), label: 'Linear', url: 'https://mcp.linear.app/mcp' });
    if (!checked.ok) { throw new Error('the draft should check'); }
    expect((await store.add(linear, checked.config, 'Issues')).ok).toBe(true);
    expect(calls['addInstance']?.[0]).toMatchObject({ system: 'mcp', instance: 'linear', description: 'Issues', config: { label: 'Linear', transport: { type: 'http' } } });
    expect(await store.configure(linear, checked.config)).toEqual({ ok: true, version: 2 });
    await store.loadList();
    expect(await store.remove(linear)).toBe(true);
    expect(store.list.value.value).toEqual([]);
  });

  it('opens one server: its status, its tools and its prompts, and closes it', async () => {
    const { hub, calls } = world();
    const store = new McpServersStore(hub);
    await store.show(linear);
    expect(store.open.value).toBe('linear');
    expect(calls['systemFns']?.[0]).toEqual({ system: 'mcp' });
    expect(calls['query']?.[0]).toEqual(promptsQuery(linear));
    expect(store.tools.value.value).toEqual([]);
    store.close();
    expect(store.open.value).toBeUndefined();
  });
});

describe('action messages', () => {
  it('reads and checks the switches as the form edits them', () => {
    expect(messagesDraft()).toEqual({ templates: false, live: false, resultChars: '1500', liveSeconds: '10' });
    expect(readMessagesDraft({ templates: true, live: true, resultChars: '800', liveSeconds: '4.5' })).toEqual({ ok: true, value: { templates: true, live: true, resultChars: 800, liveTimeoutMs: 4500 } });
    const bad = readMessagesDraft({ templates: true, live: false, resultChars: '5', liveSeconds: '600' });
    expect(!bad.ok && bad.problems).toEqual({ resultChars: 'A whole number from 100 to 20000.', liveSeconds: 'From 1 to 60 seconds.' });
  });

  it('edits an action as a draft of every form, and sends only the filled ones', () => {
    const draft = actionDraft(ACTION);
    expect(draft['active.one']).toBe('Creating {args.title}…');
    expect(draft['failed.one']).toBe('');
    expect(draftTemplates({ ...draft, 'failed.one': '  Could not create {args.title}  ' })).toEqual({
      active: { one: 'Creating {args.title}…', many: 'Creating {n} issues…' }, retry: {}, done: { one: 'Created {args.title}' }, failed: { one: 'Could not create {args.title}' },
    });
    expect(problemsByForm([{ phase: 'done', form: 'many', template: 'x', problem: 'why' }])).toEqual({ 'done.many': 'why' });
    expect(actionLook(ACTION).word).toBe('Written');
    expect(actionLook({ ...ACTION, record: undefined }).word).toBe('Not written yet');
  });

  it('says which words are in use: edits win, even over a failed write', () => {
    const record = ACTION.record;
    if (record === undefined) throw new Error('no record');
    const edited = { ...record, edited: { active: { one: 'Filing {args.title}…' }, retry: {}, done: {}, failed: {} } };
    expect(wordsInUse(ACTION)).toBe("In use: the model's messages.");
    expect(wordsInUse({ ...ACTION, record: undefined })).toContain('generic words');
    expect(wordsInUse({ ...ACTION, record: edited })).toContain('the edited messages');
    expect(wordsInUse({ ...ACTION, record: { ...edited, problem: 'timed out' } })).toContain('the edited messages');
    expect(wordsInUse({ ...ACTION, record: { ...record, problem: 'timed out' } })).toContain('the generic words');
    expect(actionDraft({ ...ACTION, record: { ...edited, problem: 'timed out' } })['active.one']).toBe('Filing {args.title}…');
  });
});

describe('MCP server form', () => {
  it('asks for a command, its arguments and environment when the transport is a command, with no sign-in', async () => {
    const { provide } = fakeHost({ hub: world().hub, system: 'mcp', page: MCP_SERVERS_PAGE });
    const wrapper = mount(McpServerForm, {
      props: { modelValue: mcpServerDraft(), 'onUpdate:modelValue': (next: ReturnType<typeof mcpServerDraft>) => wrapper.setProps({ modelValue: next }) },
      global: { provide },
    });
    expect(wrapper.find('[data-testid="server-url"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="remote-auth"]').exists()).toBe(true);
    await wrapper.find('[data-testid="server-transport"] [data-pick="stdio"]').trigger('click');
    expect(wrapper.find('[data-testid="server-command"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="server-env"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="remote-auth"]').exists()).toBe(false);
  });
});

/** The mcp client build, loaded into the SDK's runtime as the app loads it. */
const runtime = new ClientRuntime({
  online: () => true, act: () => Promise.reject(new Error('no actions here')), invoke: () => Promise.reject(new Error('no runs here')),
  submit: () => Promise.reject(new Error('no forms here')), follow: () => Promise.reject(new Error('no deliveries here')),
});
runtime.register(mcpClient);

describe('the MCP servers page', () => {
  async function page(path: readonly string[] = [], query: Record<string, string> = {}) {
    const { hub, calls } = world();
    const view = fakeHost({ hub, system: 'mcp', page: MCP_SERVERS_PAGE, path, query });
    const mounted = runtime.pageView('mcp', MCP_SERVERS_PAGE, { path, host: view.host });
    if (mounted === undefined) { throw new Error('the page should mount'); }
    const wrapper = mount(mounted.component, { props: mounted.props, global: { provide: view.provide }, attachTo: document.body });
    await flushPromises();
    return { wrapper, calls, ...view };
  }

  it('lists the servers with their state, and opens one', async () => {
    const { wrapper, moves } = await page();
    const row = wrapper.find('[data-testid="mcp-servers"] [data-service="linear"]');
    expect(row.text()).toContain('Linear');
    expect(row.text()).toContain('Needs sign-in');
    await row.find('a').trigger('click', { button: 0 });
    expect(moves).toEqual([{ path: ['linear'] }]);
  });

  it('opens the add dialog from the URL and adds a server, then goes to it', async () => {
    const { wrapper, calls, moves, notes } = await page([], { add: '1' });
    expect(wrapper.find('[data-testid="mcp-server-form"]').exists()).toBe(true);
    await wrapper.find('[data-testid="server-label"] input').setValue('Linear');
    await wrapper.find('[data-testid="server-url"] input').setValue('https://mcp.linear.app/mcp');
    await wrapper.find('[data-testid="add-service-save"]').trigger('click');
    await flushPromises();
    expect(calls['addInstance']?.[0]).toMatchObject({ system: 'mcp', instance: 'linear' });
    expect(notes[0]?.title).toBe('Added Linear');
    expect(moves.at(-1)).toEqual({ path: ['linear'], query: {} });
  });

  it('shows one server: its sign-in banner, facts, links and tabs', async () => {
    const { wrapper, moves } = await page(['linear']);
    expect(wrapper.find('[data-testid="server-needs-auth"]').exists()).toBe(true);
    expect(wrapper.find('[testid="server-facts"]').attributes('data-part')).toBe('Facts');
    expect(wrapper.find('[data-testid="server-connections"]').attributes('href')).toContain('connect');
    await wrapper.find('[data-pick="tools"]').trigger('click');
    expect(moves).toContainEqual({ path: ['linear', 'tools'] });
  });

  it('saves the settings and removes the server', async () => {
    const { wrapper, calls, moves, notes } = await page(['linear', 'settings']);
    await wrapper.find('[data-testid="server-settings"]').trigger('submit');
    await flushPromises();
    expect(calls['configureSystem']?.[0]).toMatchObject({ system: 'mcp', instance: 'linear', config: { label: 'Linear' } });
    expect(notes.map((n) => n.title)).toContain('Settings saved');
    await wrapper.find('[data-testid="server-remove"]').trigger('click');
    await wrapper.find('[data-action="confirm"]').trigger('click');
    await flushPromises();
    expect(calls['removeInstance']?.[0]).toEqual({ system: 'mcp', instance: 'linear' });
    expect(moves.at(-1)).toEqual({ path: [] });
  });

  it('saves the action message switches from the list', async () => {
    const { wrapper, calls, notes } = await page();
    const card = wrapper.find('[data-testid="action-messages"]');
    expect(card.text()).toContain('Action messages');
    await card.find('[data-testid="action-messages-templates"] input[type="checkbox"]').setValue(true);
    await card.find('[data-testid="action-messages-chars"] input').setValue('900');
    await card.find('form').trigger('submit');
    await flushPromises();
    expect(calls['setActionMessages']?.[0]).toEqual({ value: { templates: true, live: false, resultChars: 900, liveTimeoutMs: 10_000 } });
    expect(notes.map((n) => n.title)).toContain('Action messages saved');
  });

  it('shows an action\'s messages on the Messages tab, refuses a bad edit with why, and saves a good one', async () => {
    const { wrapper, calls } = await page(['linear', 'messages']);
    expect(calls['actionTemplates']?.[0]).toEqual({ system: 'mcp', instance: 'linear' });
    const tab = wrapper.find('[data-testid="server-messages"]');
    expect(tab.find('[data-testid="messages-off"]').exists()).toBe(true);
    expect(tab.find('[data-testid="action-text-create_issue-active-one"]').text()).toBe('Creating {args.title}…');
    expect(tab.text()).toContain('Generic words');
    expect(tab.text()).toContain('One message was dropped');
    await tab.find('[data-testid="action-edit-create_issue"]').trigger('click');
    await wrapper.find('[data-testid="action-field-active-one"] input').setValue('Making {args.nope}');
    await wrapper.find('[data-testid="server-messages"] form').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-testid="action-field-active-one"]').attributes('error')).toContain('no input field nope');
    await wrapper.find('[data-testid="action-field-active-one"] input').setValue('Filing {args.title}…');
    await wrapper.find('[data-testid="server-messages"] form').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-testid="action-text-create_issue-active-one"]').text()).toBe('Filing {args.title}…');
    await wrapper.find('[data-testid="action-rewrite-create_issue"]').trigger('click');
    await flushPromises();
    expect(calls['rewriteActionTemplates']?.[0]).toEqual({ fn: 'mcp/linear_create_issue' });
  });

  it('says so for a path that is no server', async () => {
    const { wrapper } = await page(['linear', 'nope']);
    expect(wrapper.find('[data-part="Empty"]').attributes('title')).toBe('No such page');
  });
});
