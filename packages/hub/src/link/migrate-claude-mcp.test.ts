/**
 * The claude config migration: a config holding a pasted hub MCP address and secret keeps the id of the MCP its
 * address names (the admins told when that MCP doesn't let the Claude system use it yet), or drops it with a notice
 * when no MCP has that route; the pasted secret stays in the hub's secrets either way (kept for going back to 0.11.0); the rest of the config
 * stays. Running it again changes nothing.
 */
import { ActorId, InstanceName, McpSlug, mintId, SystemName, type HubMcp, type InstanceRecord, type Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS } from '../api/testing/rig.ts';
import { MemoryEventBus } from '../bus/memory.ts';
import type { HubEvents } from '../bus.ts';
import { memoryLog, testStore } from '../testing.ts';
import { ConfigSecretKeeper } from './config-secrets.ts';
import { migrateClaudeHubMcp, slugOfAddress } from './migrate-claude-mcp.ts';

const ADA = ActorId.parse('act_ada');
const CLAUDE = SystemName.parse('claude');

/** A claude instance row. */
function instance(name: string): InstanceRecord {
  return { system: CLAUDE, instance: InstanceName.parse(name), description: '', status: 'disconnected', keyFingerprint: `fp-${name}`, publicKey: `pk-${name}`, version: '0.1.0', manifestHash: 'h', pairedAt: 1 };
}

/** A hub MCP at a route, with its grantees. */
function mcp(slug: string, name: string, grantees: readonly string[]): HubMcp {
  return {
    id: mintId('mcp'), slug: McpSlug.parse(slug), name, instructions: '', rules: { include: {}, exclude: {} }, toolMode: 'each', user: ADA, actor: mintId('actor'),
    secretDigest: 'd', grantees: grantees.map((name) => SystemName.parse(name)), origins: [], enabled: true, createdBy: ADA, createdAt: 1, updatedAt: 1,
  };
}

async function world() {
  const store = await testStore();
  const vault = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 5 });
  const keeper = new ConfigSecretKeeper(() => vault);
  const bus = new MemoryEventBus(() => undefined);
  const notices: Array<HubEvents['system.notice']> = [];
  bus.subscribe('system.notice', (notice) => { notices.push(notice); });
  /** Seal a config onto an instance, as configuring it with a pasted secret did. */
  const configure = async (row: InstanceRecord, value: Json): Promise<InstanceRecord> => {
    const { sealed } = await keeper.seal(row, value, undefined, ['hubMcp.secret'], ADA);
    return { ...row, config: { value: sealed, version: 3, setBy: ADA, setAt: 1 } };
  };
  const granted = mcp('ada-claude', 'Claude sessions', ['claude']);
  const notGranted = mcp('shared-tools', 'Shared tools', []);
  for (const row of [granted, notGranted]) await store.table('mcps').insert(row);
  const folders = [{ path: '/home/ada/code' }];
  const rows = [
    await configure(instance('main'), { folders, maxLive: 4, hubMcp: { url: 'https://hub.example/mcp/ada-claude', secret: 'hmcp_pasted_main', person: ADA } }),
    await configure(instance('laptop'), { folders, hubMcp: { url: 'https://hub.example/mcp/shared-tools/', secret: 'hmcp_pasted_laptop' } }),
    await configure(instance('desk'), { folders, hubMcp: { url: 'https://old-hub.example/mcp/gone', secret: 'hmcp_pasted_desk', person: ADA } }),
    { ...instance('fresh'), config: { value: { folders, hubMcp: { mcp: granted.id } }, version: 1, setBy: ADA, setAt: 1 } },
  ];
  for (const row of rows) await store.table('instances').insert(row);
  const secrets = async (): Promise<number> => (await store.table('secrets').find({ limit: 100 })).items.length;
  return {
    store, vault, notices, granted, notGranted, secrets,
    migrate: () => migrateClaudeHubMcp({ store, bus, log: memoryLog().log, clock: () => 9 }),
  };
}

describe('moving claude’s pasted hub MCP to a picked one', () => {
  it('reads the route from a pasted address', () => {
    expect(slugOfAddress('https://hub.example/mcp/ada-claude')).toBe('ada-claude');
    expect(slugOfAddress('http://192.168.1.5:4320/mcp/tools/')).toBe('tools');
    expect(slugOfAddress('https://hub.example/other/ada')).toBeUndefined();
    expect(slugOfAddress('not an address')).toBeUndefined();
  });

  it('keeps the id of the MCP the address names, drops one that names none, keeps every pasted secret and tells the admins', async () => {
    const { store, notices, granted, notGranted, secrets, migrate } = await world();
    expect(await secrets()).toBe(3);
    expect(await migrate()).toBe(3);
    const config = async (name: string): Promise<unknown> => (await store.table('instances').get({ system: CLAUDE, instance: InstanceName.parse(name) }))?.config;
    expect(await config('main')).toEqual({ value: { folders: [{ path: '/home/ada/code' }], maxLive: 4, hubMcp: { mcp: granted.id } }, version: 4, setBy: ADA, setAt: 9 });
    expect(await config('laptop')).toMatchObject({ value: { folders: [{ path: '/home/ada/code' }], hubMcp: { mcp: notGranted.id } } });
    expect(await config('desk')).toMatchObject({ value: { folders: [{ path: '/home/ada/code' }] } });
    expect(JSON.stringify(await config('desk'))).not.toContain('hubMcp');
    // a config already moved is left as it was
    expect(await config('fresh')).toEqual({ value: { folders: [{ path: '/home/ada/code' }], hubMcp: { mcp: granted.id } }, version: 1, setBy: ADA, setAt: 1 });
    // the pasted secrets stay in the hub's secrets, so a hub that goes back to 0.11.0 still has them
    expect(await secrets()).toBe(3);
    expect(notices.map((notice) => [notice.system, notice.title]).sort()).toEqual([[CLAUDE, 'Let the Claude system use Shared tools'], [CLAUDE, 'Pick the hub MCP for Claude sessions again']]);
    const allow = notices.find((notice) => notice.title.startsWith('Let'))?.body ?? '';
    expect(allow).toContain('The Claude system on laptop');
    expect(allow).toContain('Let the Claude system give its sessions these tools');
    expect(notices.find((notice) => notice.title.startsWith('Pick'))?.body).toContain('https://old-hub.example/mcp/gone');
    // again: nothing left to move
    expect(await migrate()).toBe(0);
    expect(notices).toHaveLength(2);
  });
});
