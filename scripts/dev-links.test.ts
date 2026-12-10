/**
 * `npm run dev:link` and the dev stack's link: made from the data folder's key (no password, no hub), on the LAN
 * address first with localhost and https beside it; dev and live stacks turn the hub's switch on, `fnloom start` never.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { devLoginKey, readDevSignInToken } from '../packages/hub/src/api/dev-sign-in.ts';
import { devLinkLines, lanFirst, makeDevLinks, parseTtl } from './dev-links.ts';
import { devLoginLinks } from './run-stack.ts';

describe('dev sign-in links from the command line', () => {
  it('opens with the data folder\'s key, on the LAN address first, with localhost and https beside it', () => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-devlinks-'));
    const links = makeDevLinks({ data, port: 4330, email: 'admin@example.com', ttl: 3_600_000, to: '/inbox' }, lanFirst(['100.64.0.2', '192.168.50.115']));
    expect(links.link).toMatch(/^http:\/\/192\.168\.50\.115:4330\/sign-in#dev=/);
    expect(links.local).toMatch(/^http:\/\/localhost:4330\/sign-in#dev=/);
    expect(links.https).toContain(links.link.replace('http:', 'https:'));
    const token = new URLSearchParams(new URL(links.link).hash.slice(1)).get('dev') ?? '';
    expect(readDevSignInToken(devLoginKey(data), token)).toMatchObject({ claims: { email: 'admin@example.com', to: '/inbox' } });
    expect(devLinkLines(links)[1]).toBe(`  ${links.link}`);
  });

  it('reads times like 12h, 30m and 3d', () => {
    expect([parseTtl('12h'), parseTtl('30m'), parseTtl('3d'), parseTtl('2'), parseTtl('soon')]).toEqual([43_200_000, 1_800_000, 259_200_000, 7_200_000, undefined]);
  });

  it('are on for dev and live stacks unless the settings say otherwise, and never set for fnloom start', () => {
    expect(devLoginLinks('dev', {})).toBe('true');
    expect(devLoginLinks('live', {})).toBe('true');
    expect(devLoginLinks('dev', { FNLOOM_DEV_LOGIN_LINKS: 'false' })).toBe('false');
    expect(devLoginLinks('start', { FNLOOM_DEV_LOGIN_LINKS: 'true' })).toBeUndefined();
  });
});
