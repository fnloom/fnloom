/** A hub fn that only tells the chat's person something (`hub/notify_me`): no card, no classifier, off in Read-only. */
import { describe, expect, it } from 'vitest';
import { ActorId, noFnStats, QualifiedName, RunId, SessionId, SystemName, TELLS_PERSON_TAG, type FnRecord, type Session } from '@fnloom/core';
import { fallback } from '../execution/policies.ts';
import { SessionModeGate, tellsPerson } from './gate.ts';

const NOTIFY = QualifiedName.parse('hub/notify_me');

/** A fn record with only what the gate and the fallback read. */
function fnRecord(system: string, tags: string[]): FnRecord {
  return {
    name: NOTIFY, system: SystemName.parse(system), version: 'v1', origin: 'contract', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0,
    decl: {
      name: 'notify_me', description: 'Notify the person.', kind: 'native', args: { name: 'obj', props: {} }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags, effects: { mode: 'write', free: true },
    },
  };
}

const session = (fnMode: Session['fnMode']): Session => ({
  id: SessionId.parse('ses_1'), title: '', owner: ActorId.parse('act_me'), agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [],
  status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false, ...(fnMode === undefined ? {} : { fnMode }),
});

describe('a fn that only tells the person', () => {
  it('needs no card with no policy, and goes ahead in auto mode without the classifier', async () => {
    const fn = fnRecord('hub', [TELLS_PERSON_TAG]);
    expect(tellsPerson(fn)).toBe(true);
    expect(fallback(fn)).toEqual({ effect: 'allow' });
    const asked: string[] = [];
    const gate = new SessionModeGate(() => ({ modes: () => Promise.resolve(new Map([[NOTIFY, 'write' as const]])), registry: () => Promise.resolve(new Map()) }), () => ({
      classify: (input) => { asked.push(input.fn.name); return Promise.resolve({ allow: false, reason: 'no' }); },
    }));
    const check = async (mode: Session['fnMode']) => (await gate.check({ session: session(mode), fn, args: {}, run: RunId.parse('run_1'), flags: [] })).effect;
    expect(await check('auto')).toBe('allow');
    expect(await check('full')).toBe('allow');
    // Read-only: it isn't a read, so it can't be called
    expect(await check('read')).toBe('refuse');
    expect(asked).toEqual([]);
  });

  it('is only the hub\'s: a system\'s fn with the tag is treated as any write', () => {
    const fn = fnRecord('mail', [TELLS_PERSON_TAG]);
    expect(tellsPerson(fn)).toBe(false);
    expect(fallback(fn)).toEqual({ effect: 'ask', approver: { by: 'turn-user' } });
  });
});
