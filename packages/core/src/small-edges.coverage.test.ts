/**
 * Small edges across core: empty context, the words for where every limit comes from, and the device sign-in call
 * that names exactly one of a system or a source kind.
 */
import { describe, expect, it } from 'vitest';
import { contextFit } from './context-fit.ts';
import { LimitFrom, limitFromWords } from './limits.ts';
import { connectionsSlice } from './web.ts';

describe('contextFit for empty context', () => {
  it('says it has no text, naming it by its title or as "It"', () => {
    const titled = contextFit({ title: '  Pay schedule ', content: '   ', source: 'person' });
    expect(titled).toMatchObject({ fits: false, problems: ['empty'] });
    expect(titled.fits ? '' : titled.reason).toContain('"Pay schedule" has no text: write what it should say.');
    const bare = contextFit({ source: 'person' });
    expect(bare.fits ? '' : bare.reason).toContain('It has no text');
  });
});

describe('limitFromWords', () => {
  it('has words for every source of a limit', () => {
    const words = Object.fromEntries(LimitFrom.options.map((from) => [from, limitFromWords(from)]));
    expect(words).toMatchObject({
      env: 'default', admin: 'set by an admin', chat: 'set for this chat', budget: 'per-turn budget', asked: 'asked for', ceiling: 'admin ceiling',
      agent: "the agent's own", raised: 'raised', none: 'none',
    });
    expect(limitFromWords('env', 'FNLOOM_TURN_TIME')).toBe('default, FNLOOM_TURN_TIME');
  });
});

describe('connectCode', () => {
  it('takes a system or a source kind, exactly one', () => {
    const body = connectionsSlice.endpoints.connectCode.cfg.body;
    expect(body.safeParse({ system: 'mail' }).success).toBe(true);
    expect(body.safeParse({ kind: 'google-drive' }).success).toBe(true);
    const both = body.safeParse({ system: 'mail', kind: 'google-drive' });
    expect(both.success).toBe(false);
    expect(both.error?.issues[0]?.message).toBe('Name the system or the source kind, one of them.');
    expect(body.safeParse({}).success).toBe(false);
  });
});
