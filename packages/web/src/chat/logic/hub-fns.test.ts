import { LLM_FN_KIND } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { HUB_FNS } from './hub-fns.ts';

describe('HUB_FNS', () => {
  it('names each hub fn as the hub contract does', () => {
    for (const [key, name] of Object.entries(HUB_FNS)) {
      const ref: unknown = Reflect.get(hub.fns, key);
      const named: unknown = typeof ref === 'object' && ref !== null ? Reflect.get(ref, 'name') : undefined;
      expect(named, key).toBe(name);
    }
    expect(hub.kinds.llm.name).toBe(LLM_FN_KIND);
  });
});
