/**
 * Live: `make_trigger` on a real model (skipped without a key): from plain words, its authoring agent finds the event
 * in the catalog, loads it, and writes a condition and args that check against the event and the fn, tried on the
 * sample; the saved trigger reacts to a done task and not to an active one. Run with `npm run test:live`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Json, type RunSettled } from '@fnloom/core';
import { hub, wireType } from '@fnloom/sdk';
import { localStoreConnect } from '@fnloom/sdk/server/testing';
import { liveTurn, realModel, testHub } from '@fnloom/sdk/testing';
import { describe, expect } from 'vitest';
import { z } from 'zod';
import { TriggerPayload, triggers } from '../shared/index.ts';
import { Engine } from './engine.ts';
import { triggersEnv } from './env.ts';
import { createTriggersImpl } from './impl.ts';
import { dryRun, sampleView } from './fns.ts';
import { triggersMigrations } from './store.ts';

const EVENT = 'tasks/task.state_changed';
const PAYLOAD = { name: 'obj', props: { task: { type: { name: 'text' }, docs: 'The task id.' }, name: { type: { name: 'text' }, docs: 'The task\'s name.' }, to: { type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { open: 'open', active: 'active', done: 'done' } } }, docs: 'The state after.' } } };
const done = (result: unknown): RunSettled => ({ status: 'done', result: Json.parse(result) });

describe('make_trigger, live', () => {
  realModel.it('writes a trigger from words that reacts to a done task with its name, and not to others', async (model) => {
    const dir = mkdtempSync(join(tmpdir(), 'triggers-live-'));
    const settings = triggersEnv.parse();
    const engine = new Engine({ settings });
    const kit = await testHub(triggers, createTriggersImpl({ settings, engine }), { serve: { store: { migrations: triggersMigrations } }, host: { storeConnect: localStoreConnect(dir) }, config: {}, model });
    try {
      kit.hub.onCall = (call) => {
        if (call.fn === hub.fns.events_catalog.name) return Promise.resolve(done({ detail: 'fields', types: [{ name: EVENT, description: 'A task moved from one state to another (open, active, done).', fields: ['task', 'name', 'to'], on: true }, { name: 'hub/run.settled', description: 'A run settled.', fields: ['run', 'fn', 'status'], on: true }], left: 0 }));
        if (call.fn === hub.fns.event_type.name) {
          return Promise.resolve(done({
            name: EVENT, system: 'tasks', description: 'A task moved from one state to another (open, active, done).', title: 'Task {{name}} went to {{to}}', payload: PAYLOAD, typeHash: 'h1',
            fields: [{ name: 'task', type: 'text', docs: 'The task id.' }, { name: 'name', type: 'text', docs: 'The task\'s name.' }, { name: 'to', type: 'one of open, active, done', docs: 'The state after.' }],
            sample: { task: 'rec_1', name: 'Write the release notes', to: 'done' }, audience: 'the task\'s readers', sensitivity: 'normal', untrusted: [], on: true, status: 'declared', mayListen: true, forOnePerson: true,
          }));
        }
        if (call.fn === hub.fns.fns_get.name && z.object({ fn: z.string() }).parse(call.args).fn === triggers.fns.notify.name) {
          return Promise.resolve(done({ fn: triggers.fns.notify.name, kind: 'native', description: 'Notify the person.', version: 1, available: true, args: wireType(triggers.fns.notify.args), returns: wireType(triggers.fns.notify.returns) }));
        }
        return Promise.resolve(kit.hub.fns.settle(call) ?? { status: 'failed', error: { class: 'caller', message: `No answer for ${call.fn}.` } });
      };
      const { result } = await kit.call('make_trigger', { request: 'When a task is done, notify me with the task\'s name in the title.' }, liveTurn());
      expect(result.trigger?.events).toEqual([EVENT]);
      const kept = kit.hub.fns.kept.get(result.trigger?.trigger ?? '');
      const payload = TriggerPayload.parse(kept?.saved.payload);
      const lookups = { types: () => Promise.resolve({ types: [], missing: [] }), fn: () => Promise.resolve(undefined) };
      const signature = { args: wireType(triggers.fns.notify.args), returns: wireType(triggers.fns.notify.returns) };
      const [onDone] = await dryRun(payload, [{ view: sampleView(EVENT as never, { task: 'rec_1', name: 'Ship it', to: 'done' }, 0) }], lookups, signature, undefined, { fn: 'triggers/x' as never, owner: 'act_1' });
      const [onActive] = await dryRun(payload, [{ view: sampleView(EVENT as never, { task: 'rec_2', name: 'Not yet', to: 'active' }, 0) }], lookups, signature, undefined, { fn: 'triggers/x' as never, owner: 'act_1' });
      expect(onDone).toMatchObject({ when: true, problems: [] });
      expect(JSON.stringify(onDone?.args)).toContain('Ship it');
      expect(onActive?.when).toBe(false);
    } finally {
      await kit.stop();
      await engine.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
