/**
 * The hub's telemetry on a whole hub: a hub fn run in a turn gives its run's and turn's spans to a listener (and none
 * while no one listens), and a scrape reads the new metrics from the real parts (scheduled jobs, events, consumers, the
 * event loop, browsers and the database's size).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintId, QualifiedName, type UserView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { userInfo } from '../api/web/access.ts';
import type { RunningHub } from '../boot/index.ts';
import { hubModules } from '../boot/modules.ts';
import { startHub } from '../boot/start.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL } from '../execution/testing.ts';
import { memoryLog, settle } from '../testing.ts';
import { spanIdOf, traceIdOf, type HubSpan } from './spans.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-telemetry-'));
let running: RunningHub;
let admin: UserView;

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: new ScriptedProvider() }, models: [TEST_MODEL] }) }),
  });
  const id = mintId('actor');
  await running.services.store.table('actors').insert({ id, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  admin = { id, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin' };
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Run a hub admin fn in a fresh turn of the admin's, as a chat call would; resolves once it settled. */
async function call(name: string): Promise<{ run: string; turn: string }> {
  const { store, execution, clock } = running.services;
  const user = await userInfo(running.services, admin);
  const turn = mintId('turn');
  const limits = await execution.limits.resolve({ user, turn });
  const now = clock();
  await store.table('turns').insert({ id: turn, actor: admin.id, user, time: { now, timeZone: user.timeZone, local: '' }, status: 'running', limits, cost: 0, errors: { max: 1 }, createdAt: now });
  const started = await execution.runs.start({ fn: QualifiedName.parse(`hub/${name}`), args: {}, turn, key: name, actor: admin.id, caller: admin.id, priority: limits.priority, background: false, handlers: [] });
  await started.settled;
  // the turn's root is its first run, as the chat makes it
  await store.table('turns').update(turn, { root: started.run, status: 'done', endedAt: clock() });
  return { run: started.run, turn };
}

describe('telemetry on a running hub', () => {
  it('gives a listener the spans of a run and its turn, and makes none while no one listens', async () => {
    const spans: HubSpan[] = [];
    const quiet = await call('events_catalog');
    await settle(50);
    const stop = running.services.telemetry.spans.subscribe((span) => { spans.push(span); });
    try {
      const { run, turn } = await call('events_catalog');
      await settle(100);
      const mine = spans.filter((span) => span.traceId === traceIdOf(turn));
      expect(mine.find((span) => span.kind === 'run')).toMatchObject({ name: 'run hub/events_catalog', spanId: spanIdOf('run', run), parentSpanId: spanIdOf('turn', turn), status: 'ok' });
      expect(spans.some((span) => span.traceId === traceIdOf(quiet.turn))).toBe(false);
    } finally {
      stop();
    }
  });

  it('reads job runs, events, consumers, the event loop, browsers and the database\'s size when scraped', async () => {
    await running.extensions.jobs.runNow('auth.sessions.sweep');
    const text = await running.services.telemetry.registry.render();
    expect(text).toMatch(/fnloom_job_runs_total\{job="auth\.sessions\.sweep",status="done"\} [1-9]/);
    expect(text).toMatch(/fnloom_job_duration_seconds_count\{job="auth\.sessions\.sweep"\} [1-9]/);
    expect(text).toMatch(/fnloom_db_bytes [1-9]\d*/);
    expect(text).toContain('fnloom_browsers_connected 0');
    expect(text).toMatch(/fnloom_event_loop_delay_seconds\{quantile="0\.99"\} /);
    expect(text).toContain('fnloom_queue_dead_letters{queue="work"} 0');
  });
});
