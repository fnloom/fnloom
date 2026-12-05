import { ActorId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { HubQuery } from '../query/service.ts';
import type { ListSources } from '../query/sources.ts';
import { acting, actingAs, actingAsHub } from './acting.ts';

const ann = ActorId.parse('act_ann');
const bob = ActorId.parse('act_bob');

describe('who the store reads for', () => {
  it('is the hub unless a person scope is entered, and follows the async calls inside it', async () => {
    expect(acting()).toBeUndefined();
    const seen = await actingAs({ actor: ann }, async () => {
      await Promise.resolve();
      const inner = await actingAs({ actor: bob }, async () => acting()?.actor);
      return [acting()?.actor, inner, await actingAsHub(async () => acting())];
    });
    expect(seen).toEqual([ann, bob, undefined]);
    expect(acting()).toBeUndefined();
  });

  it('runs the lists, their values and the context list as the person asking', async () => {
    const readers: Array<string | undefined> = [];
    const source = {
      page: async () => { readers.push(acting()?.actor); return { items: [], total: 0 }; },
      values: async () => { readers.push(acting()?.actor); return []; },
    };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the service reads only these two lists' page and values
    const query = new HubQuery({ runs: source, contexts: source } as unknown as ListSources);
    await query.page('runs', {}, { id: ann, role: 'member' });
    await query.values({ list: 'runs', field: 'fn' }, { id: bob, role: 'member' });
    await query.contexts({}, { id: ann, role: 'admin' }, undefined);
    expect(readers).toEqual([ann, bob, ann]);
    expect(acting()).toBeUndefined();
  });
});
