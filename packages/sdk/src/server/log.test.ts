import { LOG_MARK, type LogLine } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { LinkHost, loggedHost } from './host.ts';
import { OfflineLines, systemLogger } from './log.ts';

describe('the error field', () => {
  it('sends a string error field and a real error to the hub as their message', () => {
    const lines: LogLine[] = [];
    const log = systemLogger({ level: 'debug', json: false, console: 'none', sink: (line) => { lines.push(line); } });
    log.warn('fs.watch.failed', { folder: '/x', error: 'no such folder' });
    log.error('fs.crashed', {}, new Error('boom'));
    expect(lines[0]).toEqual({ level: 'warn', key: 'fs.watch.failed', fields: { folder: '/x', error: 'no such folder' } });
    expect(lines[1]?.fields['error']).toBe('boom');
  });
});

describe('a console the hub reads', () => {
  it('marks each line it prints with the number its line over the link has', () => {
    const lines: LogLine[] = [];
    const out: string[] = [];
    const spies = (['log', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation((line: unknown) => { out.push(`${name} ${String(line)}`); }));
    try {
      const log = systemLogger({ level: 'debug', json: false, console: 'stdout', mark: true, sink: (line) => { lines.push(line); } });
      log.info('fs.ready');
      log.error('fs.crashed', {}, new Error('boom'));
      expect(out[0]).toBe(`log ${LOG_MARK}`);
      expect(out[1]).toMatch(new RegExp(`^log ${LOG_MARK}1${LOG_MARK}.*fs\\.ready`));
      expect(out[2]).toMatch(new RegExp(`^error ${LOG_MARK}2${LOG_MARK}.*fs\\.crashed`));
      // its stack is the same line's
      expect(out[2]?.replace('error ', '').split('\n').every((line) => line.startsWith(`${LOG_MARK}2${LOG_MARK}`))).toBe(true);
      expect(lines.map((line) => line.seq)).toEqual([1, 2]);
    } finally {
      for (const spy of spies) { spy.mockRestore(); }
    }
  });
});

describe('lines logged while the hub is away', () => {
  const line = (key: string): LogLine => ({ level: 'info', key, fields: {} });

  it('are kept with their time, the oldest let go past the most, which a first line says', () => {
    let now = 0;
    const kept = new OfflineLines(2, () => ++now);
    for (const key of ['a', 'b', 'c']) { kept.keep(line(key)); }
    expect(kept.take()).toEqual([
      { level: 'warn', key: 'system.log.dropped', fields: { lines: 1, why: 'logged while the hub could not be reached' }, at: 2 }, { ...line('b'), at: 2 }, { ...line('c'), at: 3 },
    ]);
    expect(kept.take()).toEqual([]);
    kept.keep({ ...line('d'), at: 1 });
    expect(kept.take()).toEqual([{ ...line('d'), at: 1 }]);
  });

  it('are not kept when the most is 0', () => {
    const kept = new OfflineLines(0);
    kept.keep(line('a'));
    expect(kept.take()).toEqual([]);
  });
});

describe('loggedHost', () => {
  it('gives a process log before serve: structured lines with the system name, secrets masked', () => {
    const lines: unknown[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(line); });
    try {
      const { host, log } = loggedHost('notes');
      log.info('notes.ready', { token: 'hunter2', count: 1 });
      expect(host).toBeInstanceOf(LinkHost);
      const line = String(lines[0]);
      expect(line).toContain('notes.ready');
      expect(line).toContain('system=notes');
      expect(line).toContain('count=1');
      expect(line).not.toContain('hunter2');
    } finally {
      spy.mockRestore();
    }
  });
});
