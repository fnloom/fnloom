/**
 * The api config page's service check: a private address refused unless allowed, the status read without a
 * credential or a redirect, and a service that can't be reached said in words.
 */
import { ActorId } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { ApiService } from '../shared/services.ts';
import { pinnedTo } from './testing.ts';
import { checkService, summaryOf } from './config-checks.ts';

const service = (over: Partial<ApiService> = {}) => ApiService.parse({ name: 'status', label: 'Status', baseUrl: 'https://status.example.com/api', ...over });
const publicHost = () => Promise.resolve(['93.184.216.34']);

describe('the service check', () => {
  it('reads only the status, with no credential and no redirect', async () => {
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}', { status: 401 })));
    expect(await checkService(service(), { lookup: publicHost, connect: pinnedTo(fetcher) })).toMatchObject({ reached: true, status: 401 });
    const init = fetcher.mock.calls[0]?.[1];
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(JSON.stringify(init?.headers)).not.toContain('authorization');
  });

  it('refuses a private address unless the service allows it', async () => {
    const local = () => Promise.resolve(['192.168.1.5']);
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(new Response('', { status: 200 })));
    const isPrivate: unknown = expect.stringContaining('private');
    expect(await checkService(service(), { lookup: local, connect: pinnedTo(fetcher) })).toMatchObject({ reached: false, problem: isPrivate });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await checkService(service({ allowPrivate: true }), { lookup: local, connect: pinnedTo(fetcher) })).toMatchObject({ reached: true, status: 200 });
  });

  it('says a service that can’t be reached', async () => {
    expect(await checkService(service(), { lookup: publicHost, connect: pinnedTo(() => Promise.reject(new TypeError('fetch failed'))) })).toEqual({ reached: false, problem: 'This machine couldn’t reach status.example.com.' });
  });

  it('lists a service with how it signs in', () => {
    expect(summaryOf(service({ auth: { kind: 'bearer', per: 'person' }, privateTo: ActorId.parse('act_ada') }))).toMatchObject({ auth: 'bearer', per: 'person', shared: false });
  });
});
