/**
 * The config page's Test connection: a real stdio server connected with a config that isn't saved, its tools listed;
 * kept secrets filled from the saved config; a config that can't be tried yet, and a server that isn't there, each said
 * in words.
 */
import { fileURLToPath } from 'node:url';
import { SECRET_KEPT } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { NodeDialers } from './dial.ts';
import { testServer, withKeptSecrets } from './config-test.ts';

const SERVER = fileURLToPath(new URL('./fixtures/stdio-server.ts', import.meta.url));
const PARTS = { dialers: new NodeDialers(), version: 'test', connectTimeout: 10_000 };

describe('the MCP config page’s Test connection', () => {
  it('connects to a server that isn’t saved yet and lists its tools', async () => {
    const found = await testServer({ label: 'Greeter', transport: { type: 'stdio', command: process.execPath, args: [SERVER] } }, undefined, PARTS);
    expect(found).toMatchObject({ state: 'connected', toolCount: 2 });
    expect(found.tools.map((tool) => tool.name)).toEqual(['hello', 'exit']);
    expect(found.server?.protocol).toBeTruthy();
  });

  it('fills kept secrets from the saved config, and leaves them out when there is none', () => {
    const candidate = { label: 'GitHub', transport: { type: 'stdio', command: 'npx', env: SECRET_KEPT }, auth: { kind: 'none' } };
    const saved = { label: 'GitHub', transport: { type: 'stdio', command: 'npx', env: { GITHUB_TOKEN: 'ghp_1' } } };
    expect(withKeptSecrets(candidate, saved)).toEqual({ ...candidate, transport: { type: 'stdio', command: 'npx', env: { GITHUB_TOKEN: 'ghp_1' } } });
    expect(withKeptSecrets(candidate, undefined)).toEqual({ ...candidate, transport: { type: 'stdio', command: 'npx' } });
  });

  it('says a config can’t be tried yet, and a server that isn’t there', async () => {
    const invalid = await testServer({ label: '', transport: { type: 'http', url: 'not a url' } }, undefined, PARTS);
    expect(invalid).toMatchObject({ state: 'invalid', toolCount: 0 });
    expect(invalid.problem).toContain('Fix the settings first');
    const missing = await testServer({ label: 'Nowhere', transport: { type: 'stdio', command: 'no-such-mcp-command-b2' } }, undefined, PARTS);
    expect(missing.state === 'unreachable' || missing.state === 'failed').toBe(true);
    expect(missing.problem).toBeTruthy();
  });
});
