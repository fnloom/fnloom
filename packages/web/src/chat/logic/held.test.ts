import { FnBlock, QualifiedName, SystemName, TurnId, type Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { heldBanners, heldDismissed, heldLine, heldSystems, heldTail, listJoin, runBlocks, stillHeld } from './held.ts';
import type { RunView } from './runs.ts';

type Shown = Pick<RunView, 'fn' | 'outcome'>;

const done = (fn: string, result: Json): Shown => ({ fn: QualifiedName.parse(fn), outcome: { status: 'done', result } });
const held = (fn: string, system = fn.split('/')[0] ?? '') => ({ code: 'held', reason: `${fn} changed and waits for an admin to approve it`, system });
const off = (fn: string) => ({ code: 'disabled', reason: `${fn} is switched off`, system: fn.split('/')[0] ?? '' });

describe('heldSystems', () => {
  it('finds a held system where the agent tried to load one of its fns and was refused (regression: "You there?")', () => {
    const runs = [
      done('hub/fns_load', { loaded: [], refused: [{ fn: 'database/create_table', ...held('database/create_table') }] }),
      done('hub/load', { loaded: [], refused: [{ name: 'notes/tag', ...held('notes/tag') }] }),
    ];
    expect(heldSystems(runs)).toEqual([
      { system: 'database', fns: ['database/create_table'] },
      { system: 'notes', fns: ['notes/tag'] },
    ]);
  });

  it('finds none where a held fn only turns up in a listing the agent never acted on (regression: claude/send in a search)', () => {
    // the shape of the test hub's turn "What other chats do I have": a search lists claude/send blocked held among the
    // hits, the agent loads and calls hub/chat_send, and never tries claude
    const runs = [
      done('hub/fns_search', { items: [
        { item: 'fn', name: 'hub/chats_list', system: 'hub', description: 'List chats.', available: true },
        { item: 'fn', name: 'hub/chat_send', system: 'hub', description: 'Send to chats.', available: true },
        { item: 'fn', name: 'claude/send', system: 'claude', description: 'Send.', available: false,
          blocked: { code: 'held', reason: 'claude is installed and waits for an admin to review it and go live', system: 'claude' } },
      ] }),
      done('hub/fns_load', { loaded: ['hub/chat_send'], refused: [], cards: '<loaded_fns/>' }),
      done('hub/chat_send', { sent: 2 }),
      // looking a held fn up, or a context load bringing one along, is no attempt to use it either
      done('hub/fns_get', { fn: 'notes/tag', kind: 'native', description: 'Tag.', version: 1, available: false, blocked: held('notes/tag') }),
      done('hub/ctx_load', { loaded: ['shop/guide'], fns: [], fnsRefused: [{ fn: 'shop/order', ...held('shop/order') }], refused: [] }),
    ];
    expect(heldSystems(runs)).toEqual([]);
  });

  it('finds a held system in a direct call the hub refused, with no other contact (regression)', () => {
    const called: Shown = { fn: QualifiedName.parse('database/create_table'), outcome: { status: 'invalid-input', invalid: {
      source: 'schema', problems: [{ path: 'fn', message: 'database/create_table is off' }], blocked: FnBlock.parse(held('database/create_table')),
    } } };
    expect(heldSystems([called])).toEqual([{ system: 'database', fns: ['database/create_table'] }]);
    // refused args (nothing blocks the fn) and a usable fns_get are no banner
    const badArgs: Shown = { fn: QualifiedName.parse('database/create_table'), outcome: { status: 'invalid-input', invalid: { source: 'validation', problems: [{ path: 'name', message: 'required' }] } } };
    expect(heldSystems([badArgs, done('hub/fns_get', { fn: 'fs/read', available: true })])).toEqual([]);
  });

  it('gives one entry per system for the whole turn, each fn once, in the order the runs met them', () => {
    const runs = [
      done('hub/fns_load', { loaded: [], refused: [{ fn: 'database/create_table', ...held('database/create_table') }, { fn: 'database/insert_rows', ...held('database/insert_rows') }] }),
      done('hub/fns_load', { loaded: [], refused: [{ fn: 'database/create_table', ...held('database/create_table') }, { fn: 'database/drop', ...held('database/drop') }] }),
    ];
    expect(heldSystems(runs)).toEqual([{ system: 'database', fns: ['database/create_table', 'database/insert_rows', 'database/drop'] }]);
  });

  it('goes by the code alone: switched off, offline, missing or system-less blocks are no banner, whatever the reason says', () => {
    const runs = [
      done('hub/fns_load', { loaded: [], refused: [
        { fn: 'fs/write', ...off('fs/write') },
        // the reason's words never decide it
        { fn: 'fs/make', code: 'disabled', reason: 'fs/make changed and waits for an admin to approve it', system: 'fs' },
        { fn: 'git/push', code: 'system-disconnected', reason: 'git is not connected', system: 'git' },
        { fn: 'nope', code: 'not-a-name', reason: 'nope is not system/name' },
        { fn: 'odd', code: 'held', reason: 'held without a system' },
      ] }),
    ];
    expect(heldSystems(runs)).toEqual([]);
  });

  it('reads only finished hub fns with their own result shape', () => {
    const block = { loaded: [], refused: [{ fn: 'database/create_table', ...held('database/create_table') }] };
    const failed: Shown = { fn: QualifiedName.parse('hub/fns_load'), outcome: { status: 'failed', error: { class: 'fatal', code: 'x', message: 'boom' } } };
    expect(runBlocks(failed)).toEqual([]);
    expect(runBlocks({ fn: QualifiedName.parse('hub/fns_load') })).toEqual([]);
    // another fn with the same result shape is not a refusal
    expect(runBlocks(done('database/query', block))).toEqual([]);
    // a result that doesn't fit (an older hub's bare names) blocks nothing, and doesn't throw
    expect(runBlocks(done('hub/fns_load', { loaded: [], refused: ['database/create_table'] }))).toEqual([]);
    expect(runBlocks(done('hub/ctx_load', 'not an object'))).toEqual([]);
  });
});

describe('held words', () => {
  it('names the system and the fns it held', () => {
    expect(heldLine({ system: SystemName.parse('database') })).toBe('database has changes waiting for review');
    // someone who can't review reads who will
    expect(heldLine({ system: SystemName.parse('database') }, false)).toBe('database waits for an admin to review its changes');
    expect(heldTail({ fns: ['database/create_table'] })).toBe('is off until then.');
    expect(heldTail({ fns: ['database/create_table', 'database/insert_rows'] })).toBe('are off until then.');
    // the banner reads its pills out as a list: "a, b and c"
    expect([0, 1, 2].map((index) => listJoin(index, 3))).toEqual(['', ', ', ' and ']);
    expect(listJoin(1, 2)).toBe(' and ');
  });
});

describe('stillHeld', () => {
  const turn = [{ system: SystemName.parse('input'), fns: ['input/ask_choice'] }, { system: SystemName.parse('database'), fns: ['database/create_table'] }];
  const input = SystemName.parse('input');
  const database = SystemName.parse('database');

  it('drops a system an admin approved since the turn (regression: the input banner stayed after its review)', () => {
    expect(stillHeld(turn, [{ name: input, held: false }, { name: database, held: true }])).toEqual([turn[1]]);
  });

  it('drops a system the hub no longer lists, and keeps every banner before the capabilities are read or from a hub that does not say', () => {
    expect(stillHeld(turn, [{ name: database, held: true }])).toEqual([turn[1]]);
    expect(stillHeld(turn, undefined)).toEqual(turn);
    expect(stillHeld(turn, [{ name: input }, { name: database }])).toEqual(turn);
  });
});

describe('heldBanners', () => {
  const database = SystemName.parse('database');
  const claude = SystemName.parse('claude');
  const refused = (fn: string): Shown => done('hub/fns_load', { loaded: [], refused: [{ fn, ...held(fn) }] });
  const listed = (fn: string): Shown => done('hub/fns_search', { items: [{ item: 'fn', name: fn, system: fn.split('/')[0] ?? '', description: 'X.', available: false, blocked: held(fn) }] });
  const t = (turn: string, runs: Shown[]) => ({ turn: TurnId.parse(turn), runs });
  const waiting = (key = 'install:m1') => [{ name: database, held: true, heldKey: key }, { name: claude, held: true, heldKey: 'install:c1' }];

  it('shows none for a held fn a search only listed (while its system waits), and one for a refused load', () => {
    expect([...heldBanners([t('trn_1', [listed('claude/send')])], waiting())]).toEqual([]);
    expect([...heldBanners([t('trn_1', [refused('database/create_table')])], waiting())]).toEqual([['trn_1', [{ system: database, fns: ['database/create_table'] }]]]);
  });

  it('shows a system\'s banner only on the latest turn that was refused it', () => {
    const turns = [t('trn_1', [refused('database/create_table')]), t('trn_2', [refused('claude/send')]), t('trn_3', [refused('database/drop')]), t('trn_4', [])];
    const banners = heldBanners(turns, waiting());
    expect(banners.get(TurnId.parse('trn_1'))).toBeUndefined();
    expect(banners.get(TurnId.parse('trn_2'))).toEqual([{ system: claude, fns: ['claude/send'] }]);
    expect(banners.get(TurnId.parse('trn_3'))).toEqual([{ system: database, fns: ['database/drop'] }]);
    expect(banners.get(TurnId.parse('trn_4'))).toBeUndefined();
  });

  it('goes once the system is approved', () => {
    const turns = [t('trn_1', [refused('database/create_table')])];
    expect(heldBanners(turns, [{ name: database, held: false }]).size).toBe(0);
  });

  it('stays down once dismissed for the change it waits on, and shows again for a new change', () => {
    const turns = [t('trn_1', [refused('database/create_table')])];
    const dismissed = { database: 'install:m1' };
    expect(heldBanners(turns, waiting('install:m1'), dismissed).size).toBe(0);
    // before the capabilities arrive a dismissal holds, so the banner doesn't flash up
    expect(heldBanners(turns, undefined, dismissed).size).toBe(0);
    // live now, then a new change waits: the old dismissal doesn't cover it
    expect(heldBanners(turns, waiting('pending:h2'), dismissed).size).toBe(1);
    expect(heldDismissed(database, waiting('pending:h2'), dismissed)).toBe(false);
    expect(heldDismissed(claude, waiting(), dismissed)).toBe(false);
  });
});
