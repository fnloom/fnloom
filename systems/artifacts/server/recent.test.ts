import { describe, expect, it, vi } from 'vitest';
import { Recent } from './recent.ts';

describe('Recent', () => {
  it('makes a thing once, also while it is being made, and drops the least recently used when full', async () => {
    const recent = new Recent<string>(10, (value) => value.length);
    const make = vi.fn((text: string) => () => Promise.resolve(text));
    await Promise.all([recent.get('a', make('aaaa')), recent.get('a', make('aaaa'))]);
    await recent.get('b', make('bbbb'));
    expect(await recent.get('a', make('never'))).toBe('aaaa');
    await recent.get('c', make('cccc'));
    const again = vi.fn(() => Promise.resolve('new'));
    expect(await recent.get('a', again)).toBe('aaaa');
    expect(again).not.toHaveBeenCalled();
    expect(await recent.get('b', again)).toBe('new');
  });

  it('keeps no failure, and nothing larger than its room', async () => {
    const recent = new Recent<string>(3, (value) => value.length);
    await expect(recent.get('a', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await recent.get('a', () => Promise.resolve('long one'))).toBe('long one');
    expect(await recent.get('a', () => Promise.resolve('two'))).toBe('two');
  });
});
