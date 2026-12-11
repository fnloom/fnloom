/**
 * A config component's actions over the link (`configAction`): answered before the system has a config (reading
 * `ctx.config` or the chat's parts then throws, saying why), with the config once there is one; only the actions
 * `configComponent.actions` names; and the contract refused when it names an action it doesn't declare.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActorId } from '@fnloom/core';
import { action } from '../declare.ts';
import { g } from '../gin.ts';
import { manifestBody } from '../manifest.ts';
import { system } from '../system.ts';
import { serve, type RunningSystem } from './index.ts';
import { FakeHub } from './testing.ts';

const folders = system('folders', { description: 'Folders for tests.', configComponent: { component: 'FoldersConfig', mode: 'replace', actions: ['check'] } }).with({
  config: g.obj({ root: g.text() }),
  actions: {
    check: action({ description: 'Check a folder.', input: g.obj({ path: g.text(), read: g.optional(g.text()) }), returns: g.text() }),
    rename: action({ description: 'Not for the config page.', input: g.obj({}), returns: g.text() }),
  },
});

let running: RunningSystem<'folders'> | undefined;
afterEach(async () => { await running?.stop(); running = undefined; });

async function start(hub: FakeHub): Promise<RunningSystem<'folders'>> {
  running = await serve(folders, {
    actions: {
      check: (input, ctx) => {
        if (input.read === 'config') { return Promise.resolve(`root ${ctx.config.root}`); }
        if (input.read === 'session') { return Promise.resolve(ctx.session); }
        return Promise.resolve(`${input.path} checked for ${ctx.actor}`);
      },
      rename: () => Promise.resolve('renamed'),
    },
  }, { hub: 'ws://hub.test/link', state: 'unused', version: '1.0.0' }, hub.host());
  // ready only once configured: before that it is connected, which is all a config action needs
  await vi.waitFor(() => { expect(() => hub.peer()).not.toThrow(); });
  return running;
}

const ADA = ActorId.parse('act_ada');

describe('config actions', () => {
  it('answers before there is a config, and refuses what it can’t give then', async () => {
    const hub = new FakeHub();
    await start(hub);
    const peer = hub.peer();
    expect(await peer.call('configAction', { action: 'check', input: { path: '/x' }, actor: ADA })).toEqual({ result: '/x checked for act_ada' });
    await expect(peer.call('configAction', { action: 'check', input: { path: '/x', read: 'config' }, actor: ADA })).rejects.toThrow(/no valid config yet/u);
    await expect(peer.call('configAction', { action: 'check', input: { path: '/x', read: 'session' }, actor: ADA })).rejects.toThrow(/config page, not a chat/u);
    await expect(peer.call('configAction', { action: 'rename', input: {}, actor: ADA })).rejects.toThrow(/not one of the actions/u);
    await expect(peer.call('configAction', { action: 'check', input: { path: 3 }, actor: ADA })).rejects.toThrow();
  });

  it('reads the config once there is one', async () => {
    const hub = new FakeHub({ config: { root: '/srv' } });
    await start(hub);
    expect(await hub.peer().call('configAction', { action: 'check', input: { path: '/x', read: 'config' }, actor: ADA })).toEqual({ result: 'root /srv' });
  });

  it('refuses a contract whose config component names an action it doesn’t declare', () => {
    const wrong = system('wrong', { description: 'x', configComponent: { component: 'C', mode: 'beside', actions: ['nope'] } });
    expect(() => manifestBody(wrong, { version: '1' })).toThrow(/names action nope/u);
    expect(manifestBody(folders, { version: '1' }).configComponent).toEqual({ component: 'FoldersConfig', mode: 'replace', actions: ['check'] });
  });
});
