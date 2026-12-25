import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InstanceName, LOG_MARK, SystemName, type OutputLine } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryEventBus } from '../bus/memory.ts';
import { OutputFiles, type OutputFilesOptions } from './output-files.ts';
import { KeptSystemOutput, renderLogLine } from './output.ts';
import { withoutMarks, withoutNamedSecrets } from './printed.ts';

const FS = SystemName.parse('fs');
const MAIN = { system: FS, instance: InstanceName.parse('main') };
const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 24, 12);
const texts = (lines: readonly OutputLine[]): string[] => lines.map((line) => line.text);
const mark = (seq: number, text: string): string => `${LOG_MARK}${String(seq)}${LOG_MARK}${text}\n`;

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) { await rm(dir, { recursive: true, force: true }); }
});

async function files(options: Partial<OutputFilesOptions> = {}): Promise<OutputFilesOptions> {
  const dir = options.dir ?? await mkdtemp(join(tmpdir(), 'fnloom-output-'));
  if (options.dir === undefined) { dirs.push(dir); }
  return { dir, keep: 7, max: 1_000_000, clock: () => START, failed: (_system, error) => { throw error; }, ...options };
}

describe('a system\'s output', () => {
  it('renders a structured line as one line of text', () => {
    expect(renderLogLine({ level: 'warn', key: 'fs.watch.failed', fields: { folder: '/x', tries: 2 } })).toBe('warn fs.watch.failed folder=/x, tries=2');
    expect(renderLogLine({ level: 'info', key: 'fs.ready', fields: {} })).toBe('info fs.ready');
  });

  it('keeps the newest lines in memory up to its cap, and publishes each', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const published: string[] = [];
    bus.subscribe('system.output', ({ line }) => { published.push(line.text); });
    let now = 0;
    const output = new KeptSystemOutput({ bus, clock: () => ++now, max: 2 });
    output.logged(MAIN, { level: 'info', key: 'a', fields: {} });
    output.logged(MAIN, { level: 'error', key: 'b', fields: { run: 'run_1' } });
    output.note(FS, 'restarted');
    expect(await output.read({ system: FS }, 10)).toEqual([
      { at: 2, stream: 'stderr', text: 'error b run=run_1', level: 'error', instance: 'main', run: 'run_1' }, { at: 3, stream: 'hub', text: 'restarted', level: 'info' },
    ]);
    expect(texts(await output.read({ system: FS }, 1))).toEqual(['restarted']);
    expect(await output.read({ system: SystemName.parse('shop') }, 5)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(published).toEqual(['info a', 'error b run=run_1', 'restarted']);
  });

  it('notes status changes while started, and masks what the vault holds', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const output = new KeptSystemOutput({ bus, clock: () => 7, mask: (text) => text.replaceAll('hunter2', '{{vault:db}}') });
    const stop = output.start();
    bus.publish('system.status', { system: FS, status: 'connected' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stop();
    bus.publish('system.status', { system: FS, status: 'disconnected' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    output.logged(MAIN, { level: 'info', key: 'db.open', fields: { url: 'pg://me:hunter2@db' } });
    expect(texts(await output.read({ system: FS }, 5))).toEqual(['status connected', 'info db.open url=pg://me:{{vault:db}}@db']);
  });
});

describe('saved output', () => {
  it('is there after a restart, and narrows by level, words, run, instance and time', async () => {
    const options = await files();
    let now = START;
    const kept = () => new KeptSystemOutput({ bus: new MemoryEventBus(() => undefined), clock: () => now, files: new OutputFiles(options) });
    const before = kept();
    const stop = before.start();
    before.logged(MAIN, { level: 'debug', key: 'one', fields: {} });
    now += 1000;
    before.logged({ ...MAIN, instance: InstanceName.parse('laptop') }, { level: 'warn', key: 'two', fields: { run: 'run_1', why: 'Timeout' } });
    now += 1000;
    before.logged(MAIN, { level: 'error', key: 'three', fields: {} });
    await stop();

    const after = kept();
    const read = async (query: object, limit = 10): Promise<string[]> => texts(await after.read({ system: FS, ...query }, limit));
    expect(await read({})).toEqual(['debug one', 'warn two run=run_1, why=Timeout', 'error three']);
    expect(await read({}, 1)).toEqual(['error three']);
    expect(await read({ level: 'warn' })).toHaveLength(2);
    expect(await read({ text: 'TIMEOUT' })).toHaveLength(1);
    expect(await read({ run: 'run_1' })).toHaveLength(1);
    expect(await read({ instance: 'main' })).toEqual(['debug one', 'error three']);
    expect(await read({ since: START + 1000 })).toHaveLength(2);
    expect(await read({ until: START + 1000 })).toEqual(['debug one']);
    // it goes on in the day's file
    after.note(FS, 'again');
    expect((await read({})).at(-1)).toBe('again');
    expect(await readdir(join(options.dir, 'fs'))).toEqual(['2026-12-24-001.log']);
  });

  it('puts a line kept offline at the time it was logged, never later than now', async () => {
    const output = new KeptSystemOutput({ bus: new MemoryEventBus(() => undefined), clock: () => START, files: new OutputFiles(await files()) });
    output.note(FS, 'status connected');
    output.logged(MAIN, { level: 'info', key: 'early', fields: {}, at: START - 5000 });
    output.logged(MAIN, { level: 'info', key: 'ahead', fields: {}, at: START + 5000 });
    expect((await output.read({ system: FS }, 10)).map((line) => [line.text, line.at - START])).toEqual([['info early', -5000], ['status connected', 0], ['info ahead', 0]]);
  });

  it('pages back without missing lines of one moment', async () => {
    const saved = new OutputFiles(await files());
    for (let i = 0; i < 9; i++) { saved.add(FS, { at: START + Math.floor(i / 3), stream: 'stdout', text: String(i) }); }
    const last = await saved.read(FS, {}, 4);
    expect(texts(last)).toEqual(['3', '4', '5', '6', '7', '8']);
    expect(texts(await saved.read(FS, { until: last[0]?.at }, 4))).toEqual(['0', '1', '2']);
  });

  it('pages back past lines that came late without missing one from after them', async () => {
    const saved = new OutputFiles(await files());
    for (const at of [0, 9, 1, 2, 10]) { saved.add(FS, { at: START + at, stream: 'stdout', text: String(at) }); }
    const last = await saved.read(FS, {}, 2);
    expect(texts(last)).toEqual(['9', '10']);
    expect(texts(await saved.read(FS, { until: last[0]?.at }, 2))).toEqual(['1', '2']);
  });

  it('starts a new part when one is full, and lets the oldest go past its share and its days', async () => {
    let now = START;
    const options = await files({ clock: () => now, partBytes: 200, max: 600, keep: 2 });
    const saved = new OutputFiles(options);
    for (let i = 0; i < 30; i++) { saved.add(FS, { at: now, stream: 'stdout', text: `line ${String(i)} ${'x'.repeat(40)}` }); }
    await saved.flush();
    const names = await readdir(join(options.dir, 'fs'));
    expect(names.length).toBeLessThanOrEqual(4);
    expect((await saved.read(FS, {}, 1)).at(-1)?.text).toContain('line 29');
    now += 3 * DAY;
    await saved.prune();
    expect(await readdir(join(options.dir, 'fs'))).toEqual([]);
    expect(await saved.read(FS, {}, 5)).toEqual([]);
  });

  it('says when it could not write, and goes on', async () => {
    const failed = vi.fn();
    const saved = new OutputFiles(await files({ dir: join(import.meta.dirname, 'output.test.ts'), failed }));
    saved.add(FS, { at: START, stream: 'stdout', text: 'lost' });
    await saved.flush();
    expect(failed).toHaveBeenCalledOnce();
  });
});

describe('what a process prints', () => {
  function started() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const output = new KeptSystemOutput({ bus: new MemoryEventBus(() => undefined), clock: () => START });
    const child = output.process(MAIN);
    return { output, child, read: async () => texts(await output.read({ system: FS }, 50)) };
  }

  it('is kept, but for the log lines the link brings too', async () => {
    const { output, child, read } = started();
    child.text('loading\nhalf a ', 'stdout');
    child.text(`${LOG_MARK}\n`, 'stderr');
    child.text(`line\n${mark(1, 'INFO fs.ready')}`, 'stdout');
    output.logged(MAIN, { level: 'info', key: 'fs.ready', fields: {}, seq: 1 });
    child.text('(node:1) Warning: old\n', 'stderr');
    vi.advanceTimersByTime(5000);
    expect(await read()).toEqual(['loading', 'half a line', 'info fs.ready', '(node:1) Warning: old']);
  });

  it('keeps the last log lines the link never brought once it exits', async () => {
    const { output, child, read } = started();
    child.text(`${LOG_MARK}\n${mark(1, 'INFO got')}${mark(2, 'ERROR lost')}${mark(2, '  at x.ts:1')}`, 'stdout');
    child.exited(1);
    output.logged(MAIN, { level: 'info', key: 'got', fields: {}, seq: 1 });
    vi.advanceTimersByTime(5000);
    expect(await read()).toEqual(['exited with code 1', 'info got', 'ERROR lost\n  at x.ts:1']);
  });

  it('is left out for a system that does not mark its log lines, but kept from one that ends before it logs', async () => {
    const old = started();
    old.child.text('INFO fs.ready\n', 'stdout');
    old.output.logged(MAIN, { level: 'info', key: 'fs.ready', fields: {} });
    old.child.text('more\n', 'stdout');
    old.child.exited(0);
    vi.advanceTimersByTime(5000);
    expect(await old.read()).toEqual(['info fs.ready', 'exited with code 0']);

    const broken = started();
    broken.child.text('Error: Cannot find module', 'stderr');
    broken.child.exited(1);
    vi.advanceTimersByTime(5000);
    expect(await broken.read()).toEqual(['exited with code 1', 'Error: Cannot find module']);
  });

  it('has secrets left out and marks taken off', () => {
    expect(withoutNamedSecrets('DB_PASSWORD=abc123 user=me "apiKey": "k-1", Authorization: Bearer abc.def')).toBe('DB_PASSWORD=[hidden] user=me "apiKey": [hidden], Authorization: [hidden]');
    expect(withoutNamedSecrets('sent bearer abcdefghijklmnop to it')).toBe('sent bearer [hidden] to it');
    expect(withoutMarks(`${LOG_MARK}\n${mark(12, 'INFO x')}plain`)).toBe('\nINFO x\nplain');
  });
});
