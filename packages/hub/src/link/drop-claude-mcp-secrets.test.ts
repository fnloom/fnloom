/**
 * Removing the pasted hub MCP secrets 0.12.0's claude config move left behind: once a claude config no longer holds
 * its pasted hub MCP, its sealed secret goes; one a config still references (or a config still pasted) stays, and so
 * does every other secret. Running it again removes nothing.
 */
import { ActorId, InstanceName, isJsonObject, McpSlug, mintId, SystemName, type HubMcp, type InstanceRecord, type Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS } from '../api/testing/rig.ts';
import { MemoryEventBus } from '../bus/memory.ts';
import { memoryLog, testStore } from '../testing.ts';
import { ConfigSecretKeeper } from './config-secrets.ts';
import { dropClaudeHubMcpSecrets, pastedHubMcpSecretOf } from './drop-claude-mcp-secrets.ts';
import { migrateClaudeHubMcp } from './migrate-claude-mcp.ts';

const ADA = ActorId.parse('act_ada');
const CLAUDE = SystemName.parse('claude');

/** An instance row of a system. */
function instance(name: string, system = CLAUDE): InstanceRecord {
  return { system, instance: InstanceName.parse(name), description: '', status: 'disconnected', keyFingerprint: `fp-${name}`, publicKey: `pk-${name}`, version: '0.1.0', manifestHash: 'h', pairedAt: 1 };
}

/** A hub MCP at a route. */
function mcp(slug: string): HubMcp {
  return {
    id: mintId('mcp'), slug: McpSlug.parse(slug), name: slug, instructions: '', rules: { include: {}, exclude: {} }, toolMode: 'each', user: ADA, actor: mintId('actor'),
    secretDigest: 'd', grantees: [CLAUDE], origins: [], enabled: true, createdBy: ADA, createdAt: 1, updatedAt: 1,
  };
}

async function world() {
  const store = await testStore();
  const vault = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 5 });
  const keeper = new ConfigSecretKeeper(() => vault);
  /** Seal a config onto an instance, as configuring it with pasted secrets did. */
  const configure = async (row: InstanceRecord, value: Json, paths: readonly string[] = ['hubMcp.secret']): Promise<InstanceRecord> => {
    const { sealed } = await keeper.seal(row, value, undefined, paths, ADA);
    const configured = { ...row, config: { value: sealed, version: 3, setBy: ADA, setAt: 1 } };
    await store.table('instances').insert(configured);
    return configured;
  };
  await store.table('mcps').insert(mcp('ada-claude'));
  const names = async (): Promise<string[]> => (await store.table('secrets').find({ limit: 100 })).items.map((row) => row.name).sort();
  const log = memoryLog().log;
  return {
    store, vault, configure, names,
    migrate: () => migrateClaudeHubMcp({ store, bus: new MemoryEventBus(() => undefined), log, clock: () => 9 }),
    drop: () => dropClaudeHubMcpSecrets({ store, log }),
  };
}

describe('removing the pasted hub MCP secrets claude no longer uses', () => {
  it('reads the instance from a pasted hub MCP secret\'s name, and nothing from any other', () => {
    expect(pastedHubMcpSecretOf('config claude@main hubMcp.secret')).toBe('main');
    expect(pastedHubMcpSecretOf('config claude@laptop hubMcp.secret')).toBe('laptop');
    expect(pastedHubMcpSecretOf('config claude@main token')).toBeUndefined();
    expect(pastedHubMcpSecretOf('config other@main hubMcp.secret')).toBeUndefined();
    expect(pastedHubMcpSecretOf('provider:openai')).toBeUndefined();
  });

  it('removes the secrets of moved configs, keeps every other secret, and removes nothing when run again', async () => {
    const { configure, vault, names, migrate, drop } = await world();
    const folders = [{ path: '/home/ada/code' }];
    await configure(instance('main'), { folders, hubMcp: { url: 'https://hub.example/mcp/ada-claude', secret: 'hmcp_main', person: ADA } });
    await configure(instance('desk'), { folders, hubMcp: { url: 'https://old-hub.example/mcp/gone', secret: 'hmcp_desk' } });
    // another system's config secret, and a provider's key: not claude's pasted hub MCP
    await configure(instance('main', SystemName.parse('mail')), { password: 'pw' }, ['password']);
    await vault.store({ name: 'provider:openai', owner: ADA, value: 'sk' });
    expect(await migrate()).toBe(2);
    expect(await names()).toEqual(['config claude@desk hubMcp.secret', 'config claude@main hubMcp.secret', 'config mail@main password', 'provider:openai']);
    expect(await drop()).toBe(2);
    expect(await names()).toEqual(['config mail@main password', 'provider:openai']);
    // again: nothing left to remove
    expect(await drop()).toBe(0);
    expect(await names()).toEqual(['config mail@main password', 'provider:openai']);
  });

  it('keeps a secret a config still references, and every one of an instance whose config is still pasted', async () => {
    const { store, configure, names, drop } = await world();
    // not moved yet (an older hub wrote it again): its pasted secret stays
    await configure(instance('laptop'), { hubMcp: { url: 'https://hub.example/mcp/ada-claude', secret: 'hmcp_laptop' } });
    // a secret by that name another config references: it stays
    const kept = await configure(instance('main'), { hubMcp: { url: 'https://hub.example/mcp/ada-claude', secret: 'hmcp_main' } });
    const value = kept.config?.value;
    const hubMcp = isJsonObject(value) ? value['hubMcp'] : undefined;
    const sealed = isJsonObject(hubMcp) ? hubMcp['secret'] : undefined;
    expect(isJsonObject(sealed) && typeof sealed['$secret'] === 'string').toBe(true);
    await store.table('instances').put({ ...kept, config: { value: { other: sealed ?? null }, version: 4, setBy: ADA, setAt: 2 } });
    expect(await drop()).toBe(0);
    expect(await names()).toEqual(['config claude@laptop hubMcp.secret', 'config claude@main hubMcp.secret']);
    // once moved and no longer referenced, both go
    for (const name of ['laptop', 'main']) {
      const row = await store.table('instances').get({ system: CLAUDE, instance: InstanceName.parse(name) });
      if (row?.config !== undefined) await store.table('instances').put({ ...row, config: { ...row.config, value: { folders: [] } } });
    }
    expect(await drop()).toBe(2);
    expect(await names()).toEqual([]);
    expect(await drop()).toBe(0);
  });
});
