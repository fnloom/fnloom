/**
 * The claude config page's checks: folders listed (the top, a folder's subfolders, a relative path refused), a path
 * checked, Claude Code's account in words (signed in, not, not installed), and a hub MCP tested with its secret (the
 * saved one when the page sends it as kept).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from './agent-sdk.ts';
import { checkClaude, checkFolder, checkHubMcp, listFolders, type FetchLike } from './config-checks.ts';

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) { rmSync(dir, { recursive: true, force: true }); } });

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-config-'));
  made.push(dir);
  mkdirSync(join(dir, 'shop'));
  mkdirSync(join(dir, '.hidden'));
  writeFileSync(join(dir, 'notes.txt'), 'x');
  return dir;
}

describe('the folder picker’s checks', () => {
  it('lists the top, then a folder’s own folders without hidden ones or files', async () => {
    const probe = { platform: 'linux' as const, home: '/home/ada', hasDrive: () => Promise.resolve(false) };
    expect((await listFolders(null, probe)).folders).toEqual([{ name: 'Home', path: '/home/ada' }, { name: '/', path: '/' }]);
    const dir = folder();
    const listed = await listFolders(dir, { ...probe, platform: process.platform });
    expect(listed.folders.map((entry) => entry.name)).toEqual(['shop']);
  });

  it('refuses a relative path, and says what a path is', async () => {
    expect((await listFolders('code', { platform: 'linux', home: '/h', hasDrive: () => Promise.resolve(false) })).problem).toContain('isn’t a full path');
    expect(await checkFolder('code')).toMatchObject({ exists: false, note: 'That isn’t a full path.' });
    const dir = folder();
    expect(await checkFolder(dir)).toMatchObject({ exists: true, folder: true });
    expect(await checkFolder(join(dir, 'notes.txt'))).toEqual({ exists: true, folder: false, writable: false });
    expect(await checkFolder(join(dir, 'gone'))).toEqual({ exists: false, folder: false, writable: false });
  });
});

describe('the Claude Code check', () => {
  it('says who it is signed in as, and the models it offers', () => {
    const found = accountOf({ email: 'ada@example.com', subscriptionType: 'max' }, [{ value: 'sonnet', displayName: 'Sonnet', description: 'Fast' }]);
    expect(found).toEqual({ runs: true, signedIn: true, email: 'ada@example.com', how: 'claude.ai (max)', models: [{ value: 'sonnet', name: 'Sonnet', about: 'Fast' }] });
    expect(accountOf({ apiProvider: 'bedrock' }, []).how).toBe('Amazon Bedrock');
    const notSignedIn: unknown = expect.stringContaining('isn’t signed in');
    expect(accountOf({}, [])).toMatchObject({ signedIn: false, problem: notSignedIn });
  });

  it('says so when Claude Code can’t start, never throwing', async () => {
    const installIt: unknown = expect.stringContaining('install it');
    expect(await checkClaude({ account: () => Promise.reject(new Error('spawn claude ENOENT')) })).toMatchObject({ runs: false, problem: installIt });
  });
});

describe('the hub MCP check', () => {
  const minted = { connectHubMcp: () => Promise.resolve({ ok: true as const, url: 'https://hub.test/mcp/a', token: 'tok', expiresAt: 60_000 }) };

  it('asks the hub for a token, connects with it at the address the hub gave, and says what came back', async () => {
    const send = vi.fn<FetchLike>(() => Promise.resolve({ status: 200 }));
    expect(await checkHubMcp('mcp_a', minted, send)).toEqual({ minted: true, reached: true, accepted: true, status: 200 });
    expect(send.mock.calls[0]?.[0]).toBe('https://hub.test/mcp/a');
    expect(send.mock.calls[0]?.[1].headers['authorization']).toBe('Bearer tok');
    expect(await checkHubMcp('mcp_a', minted, () => Promise.resolve({ status: 401 }))).toMatchObject({ minted: true, reached: true, accepted: false, problem: 'The hub MCP refused the token the hub gave.' });
    const unreached = await checkHubMcp('mcp_a', minted, () => Promise.reject(new Error('ECONNREFUSED')));
    expect(unreached).toMatchObject({ minted: true, reached: false });
    expect(unreached.problem).toContain('couldn’t reach the hub MCP at https://hub.test/mcp/a');
  });

  it('says why the hub gave no token, and asks for a pick first', async () => {
    const send = vi.fn<FetchLike>(() => Promise.resolve({ status: 200 }));
    const refused = { connectHubMcp: () => Promise.resolve({ ok: false as const, reason: 'not-granted' as const, problem: 'That hub MCP doesn’t let this system give its sessions its tools.' }) };
    expect(await checkHubMcp('mcp_a', refused, send)).toEqual({ minted: false, reached: false, accepted: false, problem: 'That hub MCP doesn’t let this system give its sessions its tools.' });
    expect(await checkHubMcp('', minted, send)).toMatchObject({ minted: false, problem: 'Pick a hub MCP first.' });
    expect(send).not.toHaveBeenCalled();
  });
});
