/**
 * Every first-party system's config page on the mock hub (`MockConfigSystem`), made from its real contract: listed
 * with its config type and secret fields, its review naming its config component with its client build approved, and
 * that client built where the mock serves it, for the systems that draw their own config. Systems without a config
 * component of their own show the hub's form (the "before" for Phase B). Systems kept outside this repository come
 * from the modules `FNLOOM_UI_CONFIG_EXTRA` names (`extra.ts`).
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemReview, type ClientAssets } from '@fnloom/core';
import { manifestOf, type AnyContract } from '@fnloom/sdk';
import { api } from '@fnloom/system-api';
import { artifacts } from '@fnloom/system-artifacts';
import { claude } from '@fnloom/system-claude';
import { code } from '@fnloom/system-code';
import { database } from '@fnloom/system-database';
import { embedderSystem } from '@fnloom/system-embedder';
import { fs } from '@fnloom/system-fs';
import { googleCalendar } from '@fnloom/system-google-calendar';
import { images } from '@fnloom/system-images';
import { input } from '@fnloom/system-input';
import { mcp } from '@fnloom/system-mcp';
import { ollama } from '@fnloom/system-ollama';
import { outlookCalendar } from '@fnloom/system-outlook-calendar';
import { schedule } from '@fnloom/system-schedule';
import { web } from '@fnloom/system-web';
import { widgets } from '@fnloom/system-widgets';
import type { MockConfigSystem } from '../../packages/web/e2e/mockConfigs.ts';
import { EXTRA_CONFIG_SYSTEMS } from './extra.ts';
import { systemCounts, systemView } from '../../packages/web/src/admin/test/fakes.ts';

/** Each first-party system's folder under `systems/` and its contract, then the systems from outside this repository. */
export const CONFIG_SYSTEMS: Readonly<Record<string, AnyContract>> = {
  api, artifacts, claude, code, database, embedder: embedderSystem, fs, 'google-calendar': googleCalendar, images, input, mcp, ollama,
  'outlook-calendar': outlookCalendar, schedule, web, widgets,
  ...Object.fromEntries(Object.entries(EXTRA_CONFIG_SYSTEMS).map(([name, one]) => [name, one.contract])),
};

/** Where a system's client source starts: its own entry when it comes from outside, else `systems/<folder>/client`. */
const clientEntry = (folder: string): string => EXTRA_CONFIG_SYSTEMS[folder]?.client ?? fileURLToPath(new URL(`../../systems/${folder}/client/index.ts`, import.meta.url));

/**
 * The systems for the mock, each built when it draws its own config (`build`: false reuses the builds already made,
 * for a run with `FNLOOM_UI_MOCK_NO_BUILD`).
 */
export async function mockConfigSystems(options: { readonly build: boolean }): Promise<MockConfigSystem[]> {
  const { buildClient } = await import('@fnloom/sdk/build');
  const out: MockConfigSystem[] = [];
  for (const [folder, contract] of Object.entries(CONFIG_SYSTEMS)) {
    const own = contract.configComponent !== undefined;
    const outDir = join(tmpdir(), 'harness-mock-configs', folder);
    if (own && options.build) { await buildClient({ entry: clientEntry(folder), outDir }); }
    const client: ClientAssets | undefined = own ? { entry: 'index.js', hash: `mock-${folder}`, files: [] } : undefined;
    const manifest = await manifestOf(contract, { version: '1.0.0', ...(client === undefined ? {} : { client }) });
    const at = Date.UTC(2026, 11, 1);
    const review = SystemReview.parse({
      system: manifest.name, stage: 'live', manifest, facts: [], off: [], clientApproved: true, refusals: { total: 0, last: [] },
      live: { version: manifest.version, hash: manifest.hash, grants: manifest.grants ?? {}, runtime: [], by: 'act_admin', at },
    });
    const view = systemView({
      name: manifest.name, description: manifest.description, version: manifest.version, manifestHash: manifest.hash, configType: manifest.config, config: undefined,
      needsConfig: true, status: 'needs-config', counts: systemCounts({ fns: manifest.fns.length }), instanceMode: 'one',
      ...(manifest.configSecrets === undefined ? {} : { configSecrets: manifest.configSecrets }),
    });
    out.push({ view, review, ...(own ? { client: join(outDir, 'index.js') } : {}) });
  }
  return out;
}
