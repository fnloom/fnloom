/**
 * Live: `make_api` on a real model, Gemini 3.8 Flash (skipped without a key), against a fake service (no network but
 * the model): with no service named, it adds the service from the base URL the request gives, reads the operations,
 * writes a GET, has it sent with its sample, and saves it for the service. Run with `npm run test:live`.
 */
import type { ModelSchema } from '@aeye/schema';
import type { Json } from '@fnloom/core';
import type { HostLookup } from '@fnloom/sdk/server';
import { API_SERVICE_TYPE } from '../shared/services.ts';
import { liveTurn, realModel, testHub } from '@fnloom/sdk/testing';
import { describe, expect } from 'vitest';
import { api } from '../shared/index.ts';
import { apiEnv } from './env.ts';
import { createApiImpl } from './impl.ts';

/** The model this test runs on. */
const GEMINI = 'google/gemini-3.8-flash';
/**
 * Its schema rules for now: aeye's `google` rules send gin's grammar (the signature and draft tools) as `$defs` with
 * recursion, which Gemini refuses ("a ref loop of required fields", then "too complex to flatten" / "too many
 * states"). Without recursion and three levels deep, the rest is JSON text, which it takes.
 */
const GEMINI_SCHEMA: ModelSchema = {
  base: 'google',
  tools: { rules: { recursion: false }, limits: { depth: 3 }, looseRules: { rules: { recursion: false }, limits: { depth: 3 } } },
};

/** tracker.test resolves to a public address, as a real service's host would (adding a service checks its address). */
const publicHost: HostLookup = () => Promise.resolve(['93.184.216.34']);

/** The fake service: an OpenAPI document with one operation, and a repository. */
const service: typeof fetch = (input) => {
  const url = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
  const json = (status: number, value: Json) => Promise.resolve(new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } }));
  if (url === 'https://tracker.test/openapi.json') return json(200, { paths: { '/repos/{owner}/{repo}': { get: { summary: 'One repository: name, stargazers_count' } } } });
  if (url.startsWith('https://tracker.test/v1/repos/')) return json(200, { name: url.split('/').at(-1) ?? '', stargazers_count: 42 });
  return json(404, { message: 'Not Found' });
};

describe('make_api, live', () => {
  realModel.it('adds the service, writes a GET from the operations, sends it with its sample and saves it', async (model) => {
    const kit = await testHub(api, createApiImpl({ settings: apiEnv.parse(), lookup: publicHost }), { model, serve: { fetch: service } });
    try {
      const { result } = await kit.call('make_api', {
        request: 'The star count of a repository on the Tracker API (service name tracker, base URL https://tracker.test/v1, no sign-in, OpenAPI document https://tracker.test/openapi.json): GET /repos/{owner}/{repo}; args owner and repo (text); give the stargazers_count as a num. acme/web has 42.',
      }, liveTurn());
      expect(result.fn).toMatch(/^api\/tracker\./);
      // sent with its sample: the fake service's count came back
      expect(result.preview).toBe(42);
      expect(kit.hub.data.of(API_SERVICE_TYPE).map((record) => record.value)).toEqual([expect.objectContaining({ name: 'tracker', baseUrl: 'https://tracker.test/v1' })]);
      expect(kit.hub.fns.kept.get(result.fn)?.saved.routing).toBeUndefined();
    } finally {
      await kit.stop();
    }
  }, 300_000, { models: [GEMINI], schemas: { [GEMINI]: GEMINI_SCHEMA } });
});
