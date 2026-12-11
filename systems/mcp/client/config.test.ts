/**
 * One MCP server's config page: the value it hands back (kept secrets as `SECRET_KEPT`), a kept secret through the
 * kit's secret field and back, the problems in words, Test connection's outcome in words, and the page: a first run
 * says where to start, a command's fields hand back a stdio config, and Test connection sends what is typed and lists
 * the tools.
 */
import { SECRET_KEPT } from '@fnloom/core';
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcp, type McpContract } from '../shared/index.ts';
import type { ServerTest } from '../shared/shapes.ts';
import { draftOf, draftValue, mcpProblems, secretOf, testOutcome, withSecret } from './config.ts';
import { mcpServerDraft } from './logic.ts';
import McpConfig from './McpConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const LINEAR = { label: 'Linear', transport: { type: 'http', url: 'https://mcp.linear.app/mcp' }, auth: { kind: 'bearer', per: 'shared', token: SECRET_KEPT } };

describe('the MCP config logic', () => {
  it('hands back a kept secret as kept, and a typed one as typed', () => {
    const draft = mcpServerDraft(LINEAR);
    expect(secretOf(draft.auth, 'token')).toBe(SECRET_KEPT);
    expect(draftValue(draft)).toMatchObject({ auth: { kind: 'bearer', per: 'shared', token: SECRET_KEPT } });
    const replaced = withSecret(draft.auth, 'token', 'lin_new');
    expect(draftValue({ ...draft, auth: replaced })).toMatchObject({ auth: { token: 'lin_new' } });
    expect(withSecret(replaced, 'token', SECRET_KEPT).kept).toEqual(['token']);
    const env = mcpServerDraft({ label: 'GitHub', transport: { type: 'stdio', command: 'npx', args: [], env: SECRET_KEPT } });
    expect(draftValue(env)).toMatchObject({ transport: { type: 'stdio', command: 'npx', env: SECRET_KEPT } });
  });

  it('says what to fix in words', () => {
    expect(mcpProblems(mcpServerDraft(LINEAR))).toEqual({});
    const fresh = mcpProblems(mcpServerDraft());
    expect(fresh['label']?.[0]).toContain('Give it a name');
    expect(fresh['transport.url']?.[0]).toContain('Type the address');
    const bad = mcpProblems({ ...mcpServerDraft(LINEAR), url: 'mcp.linear.app', auth: { ...mcpServerDraft(LINEAR).auth, kept: [] }, maxTools: '0' });
    expect(Object.keys(bad).sort()).toEqual(['auth.token', 'maxTools', 'transport.url']);
    const stdio = mcpProblems({ ...mcpServerDraft(), label: 'x', transport: 'stdio', env: [{ name: 'GITHUB-TOKEN', value: 'v' }] });
    expect(stdio['transport.command']?.[0]).toContain('Type the command');
    expect(stdio['transport.env']?.[0]).toContain('“GITHUB-TOKEN” can’t be a variable name');
  });

  it('shows a saved config that doesn’t fit its type as it was saved, with its problems', () => {
    const draft = draftOf({ label: '', transport: { type: 'http', url: 'mcp.example.com/mcp' }, auth: { kind: 'bearer', per: 'shared' }, maxTools: 5000 });
    expect(draft).toMatchObject({ url: 'mcp.example.com/mcp', maxTools: '5000', auth: { kind: 'bearer', per: 'shared' } });
    expect(Object.keys(mcpProblems(draft)).sort()).toEqual(['auth.token', 'label', 'maxTools', 'transport.url']);
  });

  it('says what Test connection found', () => {
    const ok: ServerTest = { state: 'connected', server: { name: 'linear', version: '1.4.0', protocol: '2025-06-18' }, tools: [], toolCount: 23, prompts: 2 };
    expect(testOutcome(ok)).toEqual({ ok: true, status: 'connected', title: 'Connected: 23 tools, 2 prompts', detail: 'linear 1.4.0 · MCP 2025-06-18' });
    expect(testOutcome({ state: 'needs-auth', tools: [], toolCount: 0, problem: 'p' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
    expect(testOutcome({ state: 'unreachable', tools: [], toolCount: 0, problem: 'p' }).title).toBe('It couldn’t be reached');
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

function page(config: unknown) {
  const changes: unknown[] = [];
  const testServer = vi.fn((_input: unknown) => answered<ServerTest>({ state: 'connected', tools: [{ name: 'list_issues', readOnly: true }, { name: 'create_issue' }], toolCount: 2 }));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'mcp', page: 'config' });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `send` is read by the page
  const system = { send: { test_server: testServer } } as unknown as SystemClient<McpContract['defs']>;
  const held: { setProps?: (props: { config: unknown }) => Promise<void> } = {};
  const wrapper = mount(McpConfig, {
    props: {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a saved config with kept secrets, as the hub sends it
      config: config as never, type: mcp.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: unknown) => { changes.push(value); void held.setProps?.({ config: value }); },
    },
    global: { provide },
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a saved config with kept secrets, as the hub sends it
  held.setProps = (next) => wrapper.setProps({ config: next.config as never });
  return { wrapper, changes, testServer };
}

describe('the MCP config page', () => {
  it('starts a first run with where to begin, and hands back a command’s config', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('connect an MCP server');
    await wrapper.find('[data-testid="mcp-label"] input').setValue('GitHub');
    await wrapper.find('[data-testid="mcp-transport"] input[value="stdio"]').setValue(true);
    await wrapper.find('[data-testid="mcp-command"] input').setValue('npx');
    expect(changes.at(-1)).toMatchObject({ label: 'GitHub', transport: { type: 'stdio', command: 'npx', args: [] }, auth: { kind: 'none' } });
  });

  it('tests the connection with what is typed, kept secrets as kept, and lists the tools', async () => {
    const { wrapper, testServer } = page(LINEAR);
    await wrapper.find('[data-testid="mcp-test"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(testServer.mock.calls[0]?.[0]).toMatchObject({ config: { auth: { kind: 'bearer', per: 'shared', token: SECRET_KEPT } } });
    expect(wrapper.find('[data-testid="mcp-test"] [data-testid="config-check-outcome"]').text()).toContain('Connected: 2 tools');
    expect(wrapper.findAll('[data-testid="mcp-tools"] li').map((row) => row.text())).toEqual(['list_issuesreads only', 'create_issue']);
  });
});
