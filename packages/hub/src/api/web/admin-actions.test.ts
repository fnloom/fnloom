/** Every admin-only endpoint is classified as a read or a change for `admin.action`, as intended. */
import { hubWebSpec } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { adminRead } from './admin-actions.ts';

/** The middleware an ayepi endpoint names (`mws`), as far as this test reads it. */
const Middlewares = z.looseObject({ mws: z.array(z.looseObject({ name: z.string().optional() })).optional() });

/** The admin-only endpoints of the web API, by the middleware their spec names. */
function adminOnlyEndpoints(): string[] {
  return Object.entries(hubWebSpec.endpoints).filter(([, endpoint]) => {
    const parsed = Middlewares.safeParse(endpoint);
    return parsed.success && (parsed.data.mws ?? []).some((one) => one.name === 'adminOnly');
  }).map(([name]) => name).sort();
}

/** The admin-only endpoints that only read. A new one that reads joins this list; one that changes starts with a verb. */
const READS = [
  'actionMessages', 'actionTemplates', 'actorSettings', 'actors', 'autoClassifier', 'autoPairs', 'budgets', 'chatSettingsPolicy', 'checkCompatibility', 'checkSignInApp', 'embedder', 'eventCatalog', 'eventConsumers', 'eventCounts', 'eventsSettings', 'exportSystemData', 'fnMetrics', 'fnMetricsDays', 'fns',
  'hubBackups', 'hubLicense', 'hubLicenseReleases', 'hubTimeZone', 'hubWork', 'imageEmbedding', 'indexStatus', 'injections', 'instances', 'llmCalls', 'marketplaceDetails', 'marketplaceReview', 'marketplaceSearch', 'mcp', 'mcpSecrets', 'mcpSessions', 'mcps', 'modelCall', 'modelCalls', 'modelCategories', 'modelList', 'modelPools',
  'modelRoles', 'models', 'modelsSync', 'newContextStatus', 'notifyMeSettings', 'pairing', 'pairings', 'planAgent', 'policies', 'previewMcp', 'previewPrompt', 'previewSuggestions', 'priorityRules',
  'providers', 'recordsQuerySettings', 'refusals', 'resolveLimits', 'resources', 'runs', 'searchDecisions', 'signInApps', 'signInLimits', 'spending', 'suggestDecision', 'system', 'systemFns',
  'systemLogs', 'systemParts', 'systemReview', 'systemStore', 'systemStoreBackups', 'systemStoreMoveState', 'systems', 'toolUsage', 'updates', 'workers', 'zdr',
].sort();

describe('admin actions', () => {
  it('finds the admin-only endpoints, and says which of them only read', () => {
    const endpoints = adminOnlyEndpoints();
    expect(endpoints.length).toBeGreaterThan(100);
    expect(endpoints.filter(adminRead)).toEqual(READS);
    expect(adminRead('setZdr')).toBe(false);
    expect(adminRead('makeHubBackup')).toBe(false);
    expect(adminRead('systemStoreMove')).toBe(false);
    // an admin's edit of an action's messages, its reset and having them written again are changes
    for (const change of ['editActionTemplates', 'resetActionTemplates', 'rewriteActionTemplates']) expect(adminRead(change)).toBe(false);
    expect(adminRead('settings')).toBe(true);
  });
});
