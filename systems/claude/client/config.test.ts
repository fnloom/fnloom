/**
 * claude's config page: the problems people must fix (no folder, a relative or repeated one), the checks in words, the
 * model choices, the hub MCP picker's state, and the page itself: a first run says where to start, a folder added hands
 * the draft back, Check Claude Code lists its models, and a hub MCP is picked from the ones the hub offers (or the page
 * says none qualify, or the picked one is gone) and checked through claude's config actions.
 */
import type { Delivery } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claude, type ClaudeAccountValue, type HubMcpChoiceValue } from '../shared/index.ts';
import { claudeOutcome, claudeProblems, EMPTY_CONFIG, hubMcpOptions, hubMcpOutcome, hubMcpState, modelOptions, newFolder, type ClaudeConfig } from './config.ts';
import ClaudeConfigPage from './ClaudeConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const CLAUDE_MCP: HubMcpChoiceValue = { id: 'mcp_claude', name: 'Claude sessions', slug: 'claude', url: 'https://hub.example/mcp/claude', runsAs: { id: 'act_ada', name: 'Ada' }, exposes: '3 fns from notes' };

const SIGNED_IN: ClaudeAccountValue = { runs: true, signedIn: true, email: 'ada@example.com', how: 'claude.ai (max)', models: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }] };

describe('claude’s config problems', () => {
  it('asks for a folder, a full path, and each folder once', () => {
    expect(claudeProblems(EMPTY_CONFIG)).toEqual({ folders: ['Add at least one folder Claude may work in.'] });
    const problems = claudeProblems({ ...EMPTY_CONFIG, folders: [{ path: 'code' }, { path: '/home/ada/code/' }, { path: '/HOME/ada/code' }] });
    expect(problems['folders.0.path']?.[0]).toContain('relative path');
    expect(problems['folders.2.path']).toEqual(['This folder is already in the list.']);
    expect(claudeProblems({ ...EMPTY_CONFIG, folders: [{ path: 'C:\\code', label: 'Code' }] })).toEqual({});
  });

  it('offers the hub MCPs the hub lets Claude use, and says where the picker is', () => {
    expect(hubMcpOptions([CLAUDE_MCP]).map((option) => [option.value, option.label])).toEqual([['', 'None'], ['mcp_claude', 'Claude sessions']]);
    expect(hubMcpOptions([CLAUDE_MCP])[1]?.about).toBe('Runs as Ada, so only their sessions get it. 3 fns from notes');
    expect(hubMcpState(undefined, undefined)).toBe('loading');
    expect(hubMcpState([], undefined)).toBe('none-available');
    expect(hubMcpState([CLAUDE_MCP], undefined)).toBe('ready');
    expect(hubMcpState([CLAUDE_MCP], 'mcp_claude')).toBe('picked');
    expect(hubMcpState([], 'mcp_claude')).toBe('gone');
  });

  it('says what the checks found', () => {
    expect(claudeOutcome(SIGNED_IN)).toEqual({ ok: true, title: 'Signed in as ada@example.com', detail: 'Signs in through claude.ai (max). 2 models to choose from.' });
    expect(claudeOutcome({ runs: true, signedIn: false, models: [], problem: 'sign in' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
    expect(claudeOutcome({ runs: false, signedIn: false, models: [], problem: 'not installed' })).toMatchObject({ ok: false, title: 'Claude Code didn’t start', detail: 'not installed' });
    expect(hubMcpOutcome({ minted: true, reached: true, accepted: true, status: 200 })).toMatchObject({ ok: true, title: 'The hub gave a session token and the hub MCP answered' });
    expect(hubMcpOutcome({ minted: false, reached: false, accepted: false, problem: 'not a grantee' })).toMatchObject({ ok: false, title: 'The hub didn’t give a session token', detail: 'not a grantee' });
    expect(hubMcpOutcome({ minted: true, reached: true, accepted: false, status: 401, problem: 'refused' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
    expect(hubMcpOutcome({ minted: true, reached: false, accepted: false, problem: 'unreachable' })).toMatchObject({ ok: false, title: 'The hub MCP didn’t answer' });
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
function page(config: ClaudeConfig | undefined, offered: readonly HubMcpChoiceValue[] = [CLAUDE_MCP]) {
  const changes: ClaudeConfig[] = [];
  const send = {
    hub_mcps: vi.fn((_input: Record<string, never>) => answered({ items: [...offered] })),
    browse_folders: vi.fn((input: { path: string | null }) => answered({ path: input.path, parent: null, folders: [{ name: 'code', path: '/home/ada/code' }] })),
    check_folder: vi.fn((_input: { path: string }) => answered({ exists: true, folder: true, writable: true })),
    check_claude: vi.fn((_input: Record<string, never>) => answered(SIGNED_IN)),
    check_hub_mcp: vi.fn((_input: { mcp: string }) => answered({ minted: true, reached: true, accepted: true, status: 200 })),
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

  it('picks a hub MCP the hub offers, keeps its id, and checks it', async () => {
    const { wrapper, send, changes } = page({ ...EMPTY_CONFIG, folders: [{ path: '/home/ada/code' }] });
    await flushPromises();
    expect(send.hub_mcps).toHaveBeenCalledWith({});
    expect(wrapper.find('[data-testid="claude-hub-check"]').exists()).toBe(false);
    await wrapper.find('[data-testid="claude-hub-mcp"] [data-choice="mcp_claude"] input').setValue(true);
    expect(changes.at(-1)?.hubMcp).toEqual({ mcp: 'mcp_claude' });
    await wrapper.find('[data-testid="claude-hub-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.check_hub_mcp).toHaveBeenCalledWith({ mcp: 'mcp_claude' });
    expect(wrapper.find('[data-testid="claude-hub-check"] [data-testid="config-check-outcome"]').text()).toContain('The hub gave a session token');
    // None takes it off
    await wrapper.find('[data-testid="claude-hub-mcp"] [data-choice=""] input').setValue(true);
    expect(changes.at(-1)?.hubMcp).toBeUndefined();
  });

  it('says when no hub MCP qualifies, with the way to Admin › Hub MCP', async () => {
    const { wrapper } = page({ ...EMPTY_CONFIG, folders: [{ path: '/home/ada/code' }] }, []);
    await flushPromises();
    expect(wrapper.find('[data-testid="claude-hub-none"]').text()).toContain('Let the Claude system give its sessions these tools');
    expect(wrapper.find('[data-testid="claude-hub-admin"]').attributes('href')).toBe('/admin/mcps');
    expect(wrapper.find('[data-testid="claude-hub-mcp"]').exists()).toBe(false);
  });

  it('says when the picked hub MCP is no longer offered', async () => {
    const { wrapper } = page({ ...EMPTY_CONFIG, folders: [{ path: '/home/ada/code' }], hubMcp: { mcp: 'mcp_old' } });
    await flushPromises();
    expect(wrapper.find('[data-testid="claude-hub-gone"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="claude-hub-check"]').exists()).toBe(false);
  });

  it('keeps the parts it doesn’t change as they are', async () => {
    const saved: ClaudeConfig = { folders: [{ path: '/srv', label: 'Server' }], model: 'opus', permissionMode: 'plan', maxLive: 3, idleClose: 600_000 };
    const { wrapper, changes } = page(saved);
    await wrapper.find('[data-testid="claude-folder-label-0"] input').setValue('Srv');
    expect(changes.at(-1)).toEqual({ ...saved, folders: [{ path: '/srv', label: 'Srv' }] });
  });
});
