/**
 * The config page's checks: what Google's token endpoint answers for a known app (`invalid_grant`, the fake token
 * refused), a client it doesn't know, a wrong secret, a deleted app and no answer at all; a kept secret is the saved
 * one; and the machine's tunables as the page shows them.
 */
import { CHECK_TOKEN } from '@fnloom/calendar-kit/config';
import { SECRET_KEPT } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { checkGoogleClient, machineSettings } from './config-checks.ts';
import { calendarEnv } from './env.ts';

/** A token endpoint answering `status` with `body`, recording what it was sent. */
function endpoint(status: number, body: unknown) {
  const sent: URLSearchParams[] = [];
  const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
    sent.push(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''));
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  return { fetch, sent };
}

const INPUT = { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-typed' };

describe('google-calendar’s client check', () => {
  it('takes a refused fake token as a known app, and never sends a real one', async () => {
    const { fetch, sent } = endpoint(400, { error: 'invalid_grant', error_description: 'Bad Request' });
    expect(await checkGoogleClient(INPUT, () => undefined, { fetch })).toEqual({ verdict: 'ok', detail: 'Bad Request' });
    expect(sent[0]?.get('refresh_token')).toBe(CHECK_TOKEN);
    expect(sent[0]?.get('client_secret')).toBe('GOCSPX-typed');
  });

  it('tells an unknown client, a wrong secret and a deleted app apart', async () => {
    expect((await checkGoogleClient(INPUT, () => undefined, endpoint(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' }))).verdict).toBe('bad-id');
    expect((await checkGoogleClient(INPUT, () => undefined, endpoint(401, { error: 'invalid_client', error_description: 'Unauthorized' }))).verdict).toBe('bad-secret');
    expect((await checkGoogleClient(INPUT, () => undefined, endpoint(401, { error: 'deleted_client' }))).verdict).toBe('gone');
    expect((await checkGoogleClient(INPUT, () => undefined, endpoint(500, 'oops'))).verdict).toBe('refused');
    const down = { fetch: vi.fn(() => Promise.reject(new Error('getaddrinfo ENOTFOUND'))) };
    expect(await checkGoogleClient(INPUT, () => undefined, down)).toEqual({ verdict: 'unreachable', detail: 'Couldn’t reach Google: getaddrinfo ENOTFOUND' });
  });

  it('checks a kept secret as the saved one, and says when none is saved', async () => {
    const { fetch, sent } = endpoint(400, { error: 'invalid_grant' });
    await checkGoogleClient({ ...INPUT, clientSecret: SECRET_KEPT }, () => 'GOCSPX-saved', { fetch });
    expect(sent[0]?.get('client_secret')).toBe('GOCSPX-saved');
    expect((await checkGoogleClient({ ...INPUT, clientSecret: SECRET_KEPT }, () => undefined, { fetch })).verdict).toBe('bad-secret');
  });

  it('lists the machine’s tunables by their env names', () => {
    const listed = machineSettings(calendarEnv.parse());
    expect(listed.settings.map((s) => s.env)).toContain('CALENDAR_RETRIES');
    expect(listed.settings.find((s) => s.env === 'CALENDAR_TIMEOUT')).toMatchObject({ value: 20_000, kind: 'duration' });
  });
});
