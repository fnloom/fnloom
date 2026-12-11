/**
 * claude's config page: the problems people must fix (no folder, a relative or repeated one, a hub MCP without an
 * address or secret, a person who isn't an id), the checks in words, the model choices, and the page itself: a first
 * run says where to start, a folder added hands the draft back, Check Claude Code lists its models, and a hub MCP is
 * switched on and tested through claude's config actions.
 */
import type { Delivery } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claude, type ClaudeAccountValue } from '../shared/index.ts';
import { claudeOutcome, claudeProblems, EMPTY_CONFIG, hubMcpOutcome, modelOptions, newFolder, type ClaudeConfig } from './config.ts';
import ClaudeConfigPage from './ClaudeConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const SIGNED_IN: ClaudeAccountValue = { runs: true, signedIn: true, email: 'ada@example.com', how: 'claude.ai (max)', models: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }] };

describe('claude’s config problems', () => {
  it('asks for a folder, a full path, and each folder once', () => {
    expect(claudeProblems(EMPTY_CONFIG)).toEqual({ folders: ['Add at least one folder Claude may work in.'] });
    const problems = claudeProblems({ ...EMPTY_CONFIG, folders: [{ path: 'code' }, { path: '/home/ada/code/' }, { path: '/HOME/ada/code' }] });
    expect(problems['folders.0.path']?.[0]).toContain('relative path');
    expect(problems['folders.2.path']).toEqual(['This folder is already in the list.']);
    expect(claudeProblems({ ...EMPTY_CONFIG, folders: [{ path: 'C:\\code', label: 'Code' }] })).toEqual({});
  });

  it('asks a hub MCP for a web address, a secret and a person picked by name', () => {
    const problems = claudeProblems({ ...EMPTY_CONFIG, folders: [{ path: '/srv' }], hubMcp: { url: 'hub.local', secret: '', person: 'ada' } });
    expect(problems['hubMcp.url']?.[0]).toContain('isn’t a web address');
    expect(problems['hubMcp.secret']).toEqual(['Paste the hub MCP’s secret.']);
    expect(problems['hubMcp.person']?.[0]).toContain('pick them by name');
    expect(claudeProblems({ ...EMPTY_CONFIG, folders: [{ path: '/srv' }], hubMcp: { url: 'https://hub.example/mcp/x', secret: 's', person: 'act_ada' } })).toEqual({});
  });

  it('says what the checks found', () => {
    expect(claudeOutcome(SIGNED_IN)).toEqual({ ok: true, title: 'Signed in as ada@example.com', detail: 'Signs in through claude.ai (max). 2 models to choose from.' });
    expect(claudeOutcome({ runs: true, signedIn: false, models: [], problem: 'sign in' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
    expect(claudeOutcome({ runs: false, signedIn: false, models: [], problem: 'not installed' })).toMatchObject({ ok: false, title: 'Claude Code didn’t start', detail: 'not installed' });
    expect(hubMcpOutcome({ reached: true, accepted: false, status: 401, problem: 'refused' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
    expect(hubMcpOutcome({ reached: false, accepted: false, problem: 'unreachable' })).toMatchObject({ ok: false, title: 'The hub MCP didn’t answer' });
  });

  it('offers Claude Code’s default, its models, and a saved model it no longer lists', () => {
    expect(modelOptions(SIGNED_IN.models, 'haiku').map((option) => option.value)).toEqual(['', 'haiku', 'sonnet', 'opus']);
    expect(modelOptions([], undefined).map((option) => option.value)).toEqual(['']);
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

/** claude's config page with a fake system answering its checks, recording each `change`. */
function page(config: ClaudeConfig | undefined) {
  const changes: ClaudeConfig[] = [];
  const send = {
    browse_folders: vi.fn((input: { path: string | null }) => answered({ path: input.path, parent: null, folders: [{ name: 'code', path: '/home/ada/code' }] })),
    check_folder: vi.fn((_input: { path: string }) => answered({ exists: true, folder: true, writable: true })),
    check_claude: vi.fn((_input: Record<string, never>) => answered(SIGNED_IN)),
    check_hub_mcp: vi.fn((_input: { url: string; secret: string }) => answered({ reached: true, accepted: true, status: 200 })),
  };
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'claude', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs here')) });
  const wrapper = mount(ClaudeConfigPage, {
    props: {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `send` is read by the page
      config, type: claude.defs.config, validate: () => Promise.resolve([]), system: { online: true, send, run } as never,
      change: (value: ClaudeConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, send };
}

describe('claude’s config page', () => {
  it('starts a first run with where to begin, and adds the first folder', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('Start here: let Claude Code work on this machine');
    await wrapper.find('[data-testid="claude-add-first"]').trigger('click');
    expect(changes.at(-1)?.folders).toEqual([newFolder()]);
    expect(wrapper.find('[data-testid="config-start"]').exists()).toBe(false);
  });

  it('checks Claude Code, then offers its models', async () => {
    const { wrapper, send, changes } = page({ ...EMPTY_CONFIG, folders: [{ path: '/home/ada/code' }] });
    await wrapper.find('[data-testid="claude-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.check_claude).toHaveBeenCalledWith({});
    expect(wrapper.find('[data-testid="claude-check"] [data-testid="config-check-outcome"]').text()).toContain('Signed in as ada@example.com');
    const pick = wrapper.find('[data-testid="claude-model"] [data-pick="opus"]');
    expect(pick.exists()).toBe(true);
    await pick.trigger('click');
    expect(changes.at(-1)?.model).toBe('opus');
  });

  it('switches on the hub’s tools, and tests the hub MCP with what is typed', async () => {
    const { wrapper, send, changes } = page({ ...EMPTY_CONFIG, folders: [{ path: '/home/ada/code' }] });
    await wrapper.find('[data-testid="claude-hub-on"] input[type="checkbox"]').setValue(true);
    expect(changes.at(-1)?.hubMcp).toEqual({ url: '', secret: '' });
    await wrapper.find('[data-testid="claude-hub-url"] input').setValue('https://hub.example/mcp/ada');
    await wrapper.find('[data-testid="claude-hub-secret"] input').setValue('s3cret');
    await wrapper.find('[data-testid="claude-hub-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.check_hub_mcp).toHaveBeenCalledWith({ url: 'https://hub.example/mcp/ada', secret: 's3cret' });
    expect(wrapper.find('[data-testid="claude-hub-nobody"]').exists()).toBe(true);
  });

  it('keeps the parts it doesn’t change as they are', async () => {
    const saved: ClaudeConfig = { folders: [{ path: '/srv', label: 'Server' }], model: 'opus', permissionMode: 'plan', maxLive: 3, idleClose: 600_000 };
    const { wrapper, changes } = page(saved);
    await wrapper.find('[data-testid="claude-folder-label-0"] input').setValue('Srv');
    expect(changes.at(-1)).toEqual({ ...saved, folders: [{ path: '/srv', label: 'Srv' }] });
  });
});
