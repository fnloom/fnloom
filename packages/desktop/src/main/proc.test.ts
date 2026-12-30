/** The process plumbing the app and the background service share (`proc.ts`). */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { appendLog, eachLine, killTree, stripAnsi } from './proc.ts';

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The lines `eachLine` gives for what is written in these chunks. */
async function linesOf(chunks: readonly (string | Buffer)[]): Promise<string[]> {
  const stream = new PassThrough();
  const lines: string[] = [];
  eachLine(stream, (line) => { lines.push(line); });
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await new Promise((done) => { stream.on('close', done); setTimeout(done, 50); });
  return lines;
}

describe('eachLine', () => {
  it('gives whole lines however the output is cut, colours removed and blank lines skipped', async () => {
    const snow = Buffer.from('snow ☃\n', 'utf8');
    expect(await linesOf(['fnloom is ', 'running.\r\n\n', '\u001b[32mgreen\u001b[0m\nlast without newline'])).toEqual(['fnloom is running.', 'green', 'last without newline']);
    // the snowman's three bytes arrive in three chunks
    expect(await linesOf([snow.subarray(0, 6), snow.subarray(6, 7), snow.subarray(7)])).toEqual(['snow ☃']);
  });

  it('does nothing for a missing stream', () => {
    expect(() => { eachLine(undefined, () => undefined); eachLine(null, () => undefined); }).not.toThrow();
  });

  it('takes colour codes out', () => {
    expect(stripAnsi('\u001b[1;31mred\u001b[0m plain')).toBe('red plain');
  });
});

describe('appendLog', () => {
  it('appends lines, starting a new file past the limit with the old one kept', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-proc-'));
    made.push(dir);
    const file = join(dir, 'logs', 'hub.log');
    appendLog(file, 'one');
    appendLog(file, 'two');
    expect(readFileSync(file, 'utf8')).toBe('one\ntwo\n');
    writeFileSync(file, 'x'.repeat(20));
    appendLog(file, 'three', 10);
    expect(readFileSync(`${file}.1`, 'utf8')).toBe('x'.repeat(20));
    expect(readFileSync(file, 'utf8')).toBe('three\n');
  });

  it('never throws (a folder where the file should be)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-proc-'));
    made.push(dir);
    expect(() => { appendLog(dir, 'line'); }).not.toThrow();
    expect(existsSync(`${dir}.1`)).toBe(false);
  });
});

describe('killTree', () => {
  it('ends the tree with taskkill on Windows', () => {
    const ran: string[][] = [];
    killTree(42, { platform: 'win32', run: (command, args) => { ran.push([command, ...args]); } });
    expect(ran).toEqual([['taskkill', '/pid', '42', '/T', '/F']]);
  });

  it('ends the process group elsewhere, else the process', () => {
    const sent: [number, string][] = [];
    killTree(42, { platform: 'linux', kill: (pid, signal) => { sent.push([pid, signal]); } });
    expect(sent).toEqual([[-42, 'SIGKILL']]);
    const fallback: [number, string][] = [];
    killTree(42, { platform: 'darwin', kill: (pid, signal) => { fallback.push([pid, signal]); if (pid < 0) throw new Error('ESRCH'); } });
    expect(fallback).toEqual([[-42, 'SIGKILL'], [42, 'SIGKILL']]);
  });
});
