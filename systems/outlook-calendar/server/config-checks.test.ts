/**
 * The config page's checks: what Microsoft's token endpoint answers for a known app (`invalid_grant`, the fake token
 * refused), an unknown app, a wrong or expired secret, a disabled app, a tenant it doesn't know and no answer at all;
 * the tenant in the address; a kept secret is the saved one; and the machine's tunables.
 */
import { SECRET_KEPT } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { checkOutlookClient, machineSettings } from './config-checks.ts';
import { outlookEnv } from './env.ts';

/** A token endpoint answering `status` with `body`, recording where and what it was sent. */
function endpoint(status: number, body: unknown) {
  const sent: { url: string; fields: URLSearchParams }[] = [];
  const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, fields: new URLSearchParams(typeof init?.body === 'string' ? init.body : '') });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  return { fetch, sent };
}

const INPUT = { clientId: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', clientSecret: 'typed~secret' };
const refused = (code: string) => endpoint(401, { error: 'invalid_client', error_description: `AADSTS${code}: refused.` });

describe('outlook-calendar’s client check', () => {
  it('takes a refused fake token as a known app, at the tenant asked for (common by default)', async () => {
    const { fetch, sent } = endpoint(400, { error: 'invalid_grant', error_description: 'AADSTS9002313: Invalid request.' });
    expect((await checkOutlookClient(INPUT, () => undefined, { fetch })).verdict).toBe('ok');
    await checkOutlookClient({ ...INPUT, tenant: 'contoso.onmicrosoft.com' }, () => undefined, { fetch });
    expect(sent.map((s) => s.url)).toEqual(['https://login.microsoftonline.com/common/oauth2/v2.0/token', 'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token']);
    expect(sent[0]?.fields.get('client_secret')).toBe('typed~secret');
  });

  it('tells an unknown app, a bad secret, a disabled app and an unknown tenant apart', async () => {
    expect((await checkOutlookClient(INPUT, () => undefined, refused('700016'))).verdict).toBe('bad-id');
    expect((await checkOutlookClient(INPUT, () => undefined, refused('7000215'))).verdict).toBe('bad-secret');
    expect((await checkOutlookClient(INPUT, () => undefined, refused('7000222'))).verdict).toBe('bad-secret');
    expect((await checkOutlookClient(INPUT, () => undefined, refused('7000112'))).verdict).toBe('gone');
    expect((await checkOutlookClient(INPUT, () => undefined, endpoint(400, { error: 'invalid_request', error_description: 'AADSTS90002: Tenant not found.' }))).verdict).toBe('bad-tenant');
    expect((await checkOutlookClient(INPUT, () => undefined, refused('50000'))).verdict).toBe('refused');
    expect((await checkOutlookClient(INPUT, () => undefined, { fetch: vi.fn(() => Promise.reject(new Error('offline'))) })).verdict).toBe('unreachable');
  });

  it('checks a kept secret as the saved one, and says when none is saved', async () => {
    const { fetch, sent } = endpoint(400, { error: 'invalid_grant' });
    await checkOutlookClient({ ...INPUT, clientSecret: SECRET_KEPT }, () => 'saved~secret', { fetch });
    expect(sent[0]?.fields.get('client_secret')).toBe('saved~secret');
    expect((await checkOutlookClient({ ...INPUT, clientSecret: SECRET_KEPT }, () => undefined, { fetch })).verdict).toBe('bad-secret');
  });

  it('lists the machine’s tunables by their env names', () => {
    const listed = machineSettings(outlookEnv.parse());
    expect(listed.settings.find((s) => s.env === 'OUTLOOK_RETRIES')).toMatchObject({ value: 2, kind: 'count' });
  });
});
