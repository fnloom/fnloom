/**
 * The claude config page's checks: folders listed (the top, a folder's subfolders, a relative path refused), a path
 * checked, Claude Code's account in words (signed in, not, not installed), and a hub MCP tested with its secret (the
 * saved one when the page sends it as kept).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_KEPT } from '@fnloom/core';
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
    expect(accountOf({}, [])).toMatchObject({ signedIn: false, problem: expect.stringContaining('isn’t signed in') });
  });

  it('says so when Claude Code can’t start, never throwing', async () => {
    expect(await checkClaude({ account: () => Promise.reject(new Error('spawn claude ENOENT')) })).toMatchObject({ runs: false, problem: expect.stringContaining('install it') });
  });
});

describe('the hub MCP check', () => {
  it('sends its secret, the saved one when kept, and says what came back', async () => {
    const send = vi.fn<FetchLike>(() => Promise.resolve({ status: 200 }));
    expect(await checkHubMcp({ url: 'https://hub.test/mcp/a', secret: SECRET_KEPT }, 'saved', send)).toEqual({ reached: true, accepted: true, status: 200 });
    expect(send.mock.calls[0]?.[1].headers['authorization']).toBe('Bearer saved');
    expect(await checkHubMcp({ url: 'https://hub.test/mcp/a', secret: 'x' }, undefined, () => Promise.resolve({ status: 401 }))).toMatchObject({ reached: true, accepted: false, problem: 'The hub MCP refused this secret.' });
    expect(await checkHubMcp({ url: 'https://hub.test/mcp/a', secret: 'x' }, undefined, () => Promise.reject(new Error('ECONNREFUSED')))).toMatchObject({ reached: false, problem: 'This machine couldn’t reach that address.' });
    expect(await checkHubMcp({ url: 'hub', secret: 'x' }, undefined, send)).toMatchObject({ reached: false, problem: expect.stringContaining('web address') });
    expect(await checkHubMcp({ url: 'https://hub.test/mcp/a', secret: SECRET_KEPT }, undefined, send)).toMatchObject({ problem: 'Paste the hub MCP’s secret first.' });
  });
});
