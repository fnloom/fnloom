// Live: the real Microsoft identity platform and Graph with an Entra app and a refresh token for a test account
// (skipped, with the reason, unless MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET and MICROSOFT_REFRESH_TOKEN are set;
// MICROSOFT_TENANT defaults to common). It only reads: a token refresh, the account's calendars and the next week of
// its main calendar. Run with `npm run test:live`.
import { env } from '@ayepi/env';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FetchGraphApi } from './graph.ts';

const keys = env({
  MICROSOFT_CLIENT_ID: z.string().min(1).optional(),
  MICROSOFT_CLIENT_SECRET: z.string().min(1).optional(),
  MICROSOFT_REFRESH_TOKEN: z.string().min(1).optional(),
  MICROSOFT_TENANT: z.string().min(1).optional(),
}).parse();
const { MICROSOFT_CLIENT_ID: clientId, MICROSOFT_CLIENT_SECRET: clientSecret, MICROSOFT_REFRESH_TOKEN: refreshToken, MICROSOFT_TENANT: tenant } = keys;

describe.skipIf(clientId === undefined || clientSecret === undefined || refreshToken === undefined)('Outlook Calendar (MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, MICROSOFT_REFRESH_TOKEN)', () => {
  it('refreshes the token and reads the calendars and the next week', async () => {
    const graph = new FetchGraphApi({ fetch: (input, init) => fetch(input, init), timeout: 20_000 });
    const tokens = await graph.refresh({ clientId: clientId ?? '', clientSecret: clientSecret ?? '', tenant }, refreshToken ?? '');
    expect(tokens.access_token.length).toBeGreaterThan(10);
    const calendars = await graph.calendars(tokens.access_token);
    expect(calendars.some((calendar) => calendar.isDefaultCalendar === true)).toBe(true);
    const now = Date.now();
    const page = await graph.events(tokens.access_token, 'primary', { start: new Date(now).toISOString(), end: new Date(now + 7 * 86_400_000).toISOString(), timeZone: 'UTC', limit: 5 });
    expect(Array.isArray(page.items)).toBe(true);
  });
});
