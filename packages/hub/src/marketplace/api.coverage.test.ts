/**
 * Browse systems over the web API: an admin searches the sources that are on, reads a listing's details, and is told
 * how to install a listing nobody packaged (its review and install refuse it with the command line). Without a
 * marketplace on the hub, its calls answer that it isn't available.
 */
import { client as apiClient, server, spec } from '@ayepi/core';
import { createPluginHost } from '@ayepi/plugin';
import { hubWebSpec, SystemName, type CapabilityName, type HubWebSpec } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { rig, TEST_KEYS } from '../api/testing/rig.ts';
import { webPlugins, type WebPluginOptions } from '../api/web/index.ts';
import { memoryLog } from '../testing.ts';
import { Marketplace, type MarketplaceSource } from './index.ts';
import { MarketplaceInstaller } from './install.ts';

/** The web API with the marketplace plugin given `marketplace`, signed in as the admin. */
async function signedIn(marketplace: WebPluginOptions['marketplace']) {
  const r = await rig();
  const app = server(spec({ endpoints: {} }), []);
  const host = createPluginHost(app);
  for (const plugin of webPlugins(r.hub, { secret: TEST_KEYS.jwtSecret, sockets: app.ws, ...(marketplace === undefined ? {} : { marketplace }) })) await host.install(plugin);
  const client = apiClient<HubWebSpec>({ baseUrl: 'http://hub', manifest: hubWebSpec, validate: hubWebSpec, fetchImpl: (req) => app.fetch(req) });
  const tokens = await client.call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: await r.hub.api.auth.openSetup() ?? 'none' });
  return { client, as: { headers: { authorization: `Bearer ${tokens.access}` } } };
}

/** A company source listing one system nobody packaged (an npm package). */
const company: MarketplaceSource = {
  name: 'company', capability: 'marketplace.private',
  search: ({ text }) => Promise.resolve([{ name: SystemName.parse('crm'), title: 'CRM', description: 'Customers.', install: { type: 'npm' as const, spec: '@acme/fnloom-crm' } }].filter((one) => one.name.includes(text))),
};

function installer(): MarketplaceInstaller {
  const on = new Set<CapabilityName>(['marketplace.private']);
  return new MarketplaceInstaller({
    marketplace: new Marketplace([company], (name) => on.has(name)), log: memoryLog().log, maxUnpacked: 1_000_000,
    put: () => Promise.reject(new Error('nothing is stored')),
    installZip: () => Promise.reject(new Error('nothing installs')),
    installCarried: () => Promise.reject(new Error('nothing is carried')),
    installedVersion: () => Promise.resolve(undefined),
  });
}

describe('the marketplace over the web API', () => {
  it('searches, reads details, and refuses to review or install a listing nobody packaged, with the command that installs it', async () => {
    const { client, as } = await signedIn(installer);
    const found = await client.call('marketplaceSearch', { text: 'crm', limit: 10 }, as);
    expect(found.listings.map((one) => [one.name, one.source, one.blocked])).toEqual([['crm', 'company', 'source-only']]);
    expect((await client.call('marketplaceSearch', { text: 'nothing', limit: 10 }, as)).listings).toEqual([]);
    const details = await client.call('marketplaceDetails', { source: 'company', name: 'crm' }, as);
    expect(details.listing.name).toBe('crm');
    expect(details.note).toContain('Nobody packaged it');
    await expect(client.call('marketplaceReview', { source: 'company', name: SystemName.parse('crm') }, as)).rejects.toMatchObject({ status: 422, code: 'SOURCE_ONLY' });
    await expect(client.call('marketplaceInstall', { source: 'company', name: SystemName.parse('crm') }, as)).rejects.toThrow('fnloom system install @acme/fnloom-crm');
  });

  it('answers that the marketplace isn’t available on a hub without one', async () => {
    const { client, as } = await signedIn(undefined);
    await expect(client.call('marketplaceSearch', { text: '', limit: 5 }, as)).rejects.toMatchObject({ status: 503, code: 'NO_MARKETPLACE' });
  });
});
