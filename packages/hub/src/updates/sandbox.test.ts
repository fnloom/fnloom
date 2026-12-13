/**
 * Release code run sandboxed: a checker gets this hub's facts, asks its probes (the hub answers them), and its report is
 * the answer; one on a single system gets only the system. A checker that crashes says how it stopped (with the end of
 * what it wrote), one that runs too long is stopped, and a probe the hub can't answer stops it.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckFacts, SystemFacts } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { runChecker, runSystemCheck, sandboxFlags } from './sandbox.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-sandbox-'));
function script(name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, body);
  return file;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the stand-in checkers never read the facts
const FACTS = { hub: { version: '1.0.0' } } as unknown as CheckFacts;
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the stand-in checkers read only the name
const SHOP = { name: 'shop' } as unknown as SystemFacts;

describe('sandboxed release code', () => {
  it('reads only its own file, and writes only its folder when it has one', () => {
    expect(sandboxFlags('/u/check.mjs')).toEqual(['--permission', '--allow-fs-read=/u/check.mjs']);
    expect(sandboxFlags('/u/updater.mjs', '/u')).toEqual(['--permission', '--allow-fs-read=/u/updater.mjs', '--allow-fs-read=/u', '--allow-fs-write=/u']);
  });

  it('runs a checker: its probes are answered by the hub, and its report comes back', async () => {
    const file = script('probing.cjs', `
      process.on('message', (m) => {
        if (m.type === 'facts') process.send({ type: 'probes', probes: [{ id: 'p1', op: 'count', table: 'runs', timeoutMs: 100 }] });
        else if (m.type === 'answers') { process.send({ type: 'report', report: { to: m.answers[0].id + ':' + m.answers[0].value, verdict: 'ok', checks: [] } }); setTimeout(() => process.exit(0), 50); }
      });`);
    const asked: unknown[] = [];
    const report = await runChecker(file, { facts: FACTS, target: {}, answer: (probes) => { asked.push(...probes); return Promise.resolve([{ id: 'p1', ok: true, value: 3 }]); } });
    expect(report).toMatchObject({ to: 'p1:3' });
    expect(asked).toEqual([{ id: 'p1', op: 'count', table: 'runs', timeoutMs: 100 }]);
  });

  it('stops a checker whose probe the hub can’t answer', async () => {
    const file = script('asks.cjs', `process.on('message', (m) => { if (m.type === 'facts') process.send({ type: 'probes' }); });`);
    await expect(runChecker(file, { facts: FACTS, target: {}, answer: () => Promise.reject(new Error('no such table')) })).rejects.toThrow('no such table');
  });

  it('says how a checker that crashed stopped, with the end of what it wrote', async () => {
    const file = script('crash.cjs', `process.stderr.write('line one\\nboom at the end\\n'); process.exit(3);`);
    await expect(runChecker(file, { facts: FACTS, target: {}, answer: () => Promise.resolve([]) })).rejects.toThrow(/stopped with 3: .*boom at the end/);
  });

  it('stops a checker that takes too long', async () => {
    const file = script('slow.cjs', `setInterval(() => {}, 1000); process.on('message', () => {});`);
    await expect(runChecker(file, { facts: FACTS, target: {}, answer: () => Promise.resolve([]), timeout: 300 })).rejects.toThrow("didn't finish in time");
  });

  it('checks one system on its own', async () => {
    const file = script('system.cjs', `
      process.on('message', (m) => {
        if (m.type === 'system') { process.send({ type: 'other' }); process.send({ type: 'report', report: { to: m.system.name + '@' + m.target.v, verdict: 'ok', checks: [] } }); setTimeout(() => process.exit(0), 50); }
      });`);
    const report = await runSystemCheck(file, SHOP, { v: '2.0.0' });
    expect(report).toMatchObject({ to: 'shop@2.0.0' });
  });

  it('says a system check stopped early, or took too long', async () => {
    const crash = script('system-crash.cjs', 'process.exit(4);');
    await expect(runSystemCheck(crash, SHOP, {})).rejects.toThrow('stopped with 4');
    const slow = script('system-slow.cjs', `setInterval(() => {}, 1000); process.on('message', () => {});`);
    await expect(runSystemCheck(slow, SHOP, {}, 300)).rejects.toThrow("didn't finish in time");
  });
});
