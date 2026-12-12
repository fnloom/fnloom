/**
 * MCP scopes over the catalog and the resource router: an unknown MCP exposes nothing, a scope is cached until its
 * record or what it depends on changes (the catalog, a system, resource roots, the MCP itself), a scope that fails to
 * resolve is not kept, a resource is judged by the system serving it, and a fn whose signature no longer parses names
 * no types.
 */
import { ActorId, HubMcp, HubMcpId, InstanceName, NameGlob, QualifiedName, ResourceRoot, SystemName, type FnRecord, type McpRules } from '@fnloom/core';
import { fn, g } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { TestCatalog } from '../execution/testing.ts';
import { RecordingBus } from '../testing.ts';
import type { RoutedRoot } from '../link/index.ts';
import { CatalogMcpScopes, resolveRules, selectsResource } from './scopes.ts';

const FS = SystemName.parse('fs');
const MCP = HubMcpId.parse('mcp_one');
const RULES: McpRules = { include: { systems: [FS] }, exclude: {} };
const ALICE = ActorId.parse('act_alice');
const MAIN = InstanceName.parse('main');
const ROOT: RoutedRoot = { system: FS, instance: MAIN, root: ResourceRoot.parse({ uri: 'file://main/', name: 'main', description: 'Main.', index: 'none', ignore: [], watch: false }) };

/** The MCP record, as the registry keeps it. */
const mcpRecord = (updatedAt: number, rules: McpRules): HubMcp => HubMcp.parse({
  id: MCP, slug: 'one', name: 'One', instructions: '', rules, toolMode: 'each', user: ALICE, actor: ActorId.parse('act_mcp'), secretDigest: 'd',
  grantees: [], origins: [], enabled: true, createdBy: ALICE, createdAt: 1, updatedAt,
});

function setup() {
  const catalog = new TestCatalog();
  const read = catalog.add('fs', 'read', fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text() }));
  let fns: FnRecord[] = [read];
  let updatedAt = 1;
  let rules: McpRules = RULES;
  const reads = { catalog: 0, closure: 0 };
  let failing = false;
  const scopes = new CatalogMcpScopes({
    bus: new RecordingBus(),
    registry: () => ({ record: (mcp) => Promise.resolve(mcp === MCP ? mcpRecord(updatedAt, rules) : undefined) }),
    catalog: () => ({
      fns: () => { reads.catalog += 1; return failing ? Promise.reject(new Error('catalog down')) : Promise.resolve(fns); },
      entries: () => Promise.resolve([]),
      typeClosure: (names) => { reads.closure += 1; return Promise.resolve({ order: [...names], missing: [] }); },
    }),
    resources: () => ({
      roots: () => [ROOT],
      route: (uri) => (uri.startsWith('file://main/') ? ROOT : undefined),
    }),
  });
  return {
    scopes, reads, read,
    setFns: (next: FnRecord[]) => { fns = next; },
    touch: (next: McpRules = rules) => { rules = next; updatedAt += 1; },
    fail: (on: boolean) => { failing = on; },
  };
}

describe('MCP scopes over the catalog', () => {
  it('expose nothing for an MCP that doesn\'t exist', async () => {
    const { scopes } = setup();
    const scope = await scopes.scope(HubMcpId.parse('mcp_gone'));
    expect([scope.fns.size, scope.types.size, scope.context.size, scope.allowsResource('file://main/a')]).toEqual([0, 0, 0, false]);
  });

  it('cache a scope until its record changes, and judge a resource by the system serving it', async () => {
    const s = setup();
    const scope = await s.scopes.scope(MCP);
    expect([...scope.fns]).toEqual(['fs/read']);
    expect(scope.allowsResource('file://main/notes.md')).toBe(true);
    expect(scope.allowsResource('file://other/x')).toBe(false);
    expect(scope.allowsResource('not a uri')).toBe(false);
    await s.scopes.scope(MCP);
    expect(s.reads.catalog).toBe(1);
    s.touch({ include: {}, exclude: {} });
    expect([...(await s.scopes.scope(MCP)).fns]).toEqual([]);
    expect(s.reads.catalog).toBe(2);
  });

  it('drop what is cached when the catalog, a system, resource roots or the MCP change', async () => {
    const s = setup();
    const bus = new RecordingBus();
    const scopes = new CatalogMcpScopes({
      bus,
      registry: () => ({ record: () => Promise.resolve(mcpRecord(1, RULES)) }),
      catalog: () => ({ fns: () => { s.reads.catalog += 1; return Promise.resolve([s.read]); }, entries: () => Promise.resolve([]), typeClosure: (names) => Promise.resolve({ order: [...names], missing: [] }) }),
      resources: () => ({ roots: () => [], route: () => undefined }),
    });
    await scopes.scope(MCP);
    const events: Array<() => void> = [
      () => { bus.publish('catalog.changed', { added: [], removed: [], fns: [] }); },
      () => { bus.publish('system.status', { system: FS, status: 'disconnected' }); },
      () => { bus.publish('resources.roots', { system: FS, roots: [] }); },
      () => { bus.publish('mcp.changed', { mcp: MCP, removed: false }); },
    ];
    for (const [i, publish] of events.entries()) {
      publish();
      await scopes.scope(MCP);
      expect(s.reads.catalog).toBe(i + 2);
    }
    // another MCP's change keeps this one's
    bus.publish('mcp.changed', { mcp: HubMcpId.parse('mcp_two'), removed: true });
    await scopes.scope(MCP);
    expect(s.reads.catalog).toBe(5);
  });

  it('do not keep a scope that failed to resolve', async () => {
    const s = setup();
    s.fail(true);
    await expect(s.scopes.scope(MCP)).rejects.toThrow('catalog down');
    s.fail(false);
    expect([...(await s.scopes.scope(MCP)).fns]).toEqual(['fs/read']);
    expect(s.reads.catalog).toBe(2);
  });

  it('name no types for a fn whose signature no longer parses', async () => {
    const s = setup();
    s.setFns([{ ...s.read, decl: { ...s.read.decl, args: { name: 'no-such-type-kind' } } }]);
    const preview = await s.scopes.preview(RULES);
    expect(preview.fns).toEqual(['fs/read']);
    expect(preview.types).toEqual([]);
    expect(s.reads.closure).toBe(0);
  });
});

describe('resolving rules, the edges', () => {
  it('select a resource by the system serving it, and warn about an excluded type only another type needs', async () => {
    expect(selectsResource({ systems: [FS] }, 'file://x/a', { system: FS })).toBe(true);
    expect(selectsResource({ systems: [FS] }, 'file://x/a', undefined)).toBe(false);
    const catalog = new TestCatalog();
    const read = catalog.add('fs', 'read', fn({ description: 'Read.', args: g.obj({}), returns: g.text() }));
    const ENTRY = QualifiedName.parse('fs/Entry');
    const STAT = QualifiedName.parse('fs/Stat');
    const preview = await resolveRules({ include: { systems: [FS] }, exclude: { types: [NameGlob.parse(STAT)] } }, {
      fns: [read], types: [{ name: ENTRY, system: FS }, { name: STAT, system: FS }], context: [], roots: [],
      references: () => [ENTRY],
      closure: () => Promise.resolve({ order: [STAT, ENTRY], missing: [] }),
    });
    expect(preview.warnings).toEqual(['fs/Stat is excluded, but another exposed type needs it, so it is exposed.']);
    expect(preview.types).toEqual([ENTRY, STAT]);
  });
});
