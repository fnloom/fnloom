/**
 * The claude system's shared shapes, now that they ship with the system (item 9): a machine's config reads the same
 * through gin as through zod (the case `@fnloom/sdk`'s zod-gin test kept while the shape was in core), and the
 * contract declares the fleet and session pages its client draws.
 */
import { ginOf, parseValue } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { CLAUDE_PAGES, claude, ClaudeInstanceConfig } from './index.ts';

describe('the claude shapes', () => {
  it('reads a Claude machine the same through gin as through zod', () => {
    const value = { folders: [{ path: 'C:/work', label: 'Work' }], permissionMode: 'acceptEdits', maxLive: 4, hubMcp: { mcp: 'mcp_claude' } };
    const type = ginOf(ClaudeInstanceConfig);
    expect(ClaudeInstanceConfig.parse(parseValue(type, value))).toEqual(ClaudeInstanceConfig.parse(value));
    expect(() => parseValue(type, { folders: [{ path: 'C:/work' }], maxLive: 0 })).toThrow();
    // a config from before the hub supplied the address and token is moved by the hub (`link/migrate-claude-mcp.ts`)
    expect(() => ClaudeInstanceConfig.parse({ ...value, hubMcp: { url: 'https://hub.example/mcp/claude', secret: 's' } })).toThrow();
  });

  it('declares the fleet in the main nav and one session as a hidden page', () => {
    expect(claude.pages.map((page) => [page.segment, page.nav, page.access, page.component])).toEqual([
      [CLAUDE_PAGES.fleet, 'main', 'everyone', 'FleetPage'],
      [CLAUDE_PAGES.session, 'hidden', 'everyone', 'SessionPage'],
    ]);
  });
});
