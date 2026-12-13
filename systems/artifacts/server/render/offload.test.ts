/**
 * Rendering in the render worker keeps the system's thread free: while Mermaid loads and parses, a big diagram is laid
 * out and drawn and a document is typeset, a timer on this thread keeps firing on time (the link's heartbeat and the
 * supervisor's checks ride on the same loop). A job over its time limit is stopped with a plain error and the next
 * job gets a fresh worker. Runs the real entry (main.ts) in its worker role.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MermaidChecker } from '../mermaid/check.ts';
import { compileTypst, drawPure, reviveRenderError as revive, svgToPng, useRenderPool } from './offload.ts';
import { RenderPool, RenderTimedOut } from './pool.ts';
import { TypstFailed } from './typst.ts';

const ENTRY = new URL('../main.ts', import.meta.url);

/** The diagram the 2026-12-13 freeze was writing. */
const INCIDENT = `flowchart TD
    Person[Person in chat]
    Hub[Hub: runs chats, keeps run records, holds admin settings]
    Fns[Fns: actions the person runs in chat]
    Systems[Systems: api, artifacts, code, database, fs, images, input, ollama, schedule, tasks, web, widgets, google-calendar]
    Data[Data: hub records + databases]
    Approvals[Approvals: admin rules, person approves changes]
    Schedules[Schedules: fn runs at set times]
    Person -->|asks / runs a fn| Hub
    Hub -->|loads| Fns
    Fns -->|belong to| Systems
    Systems -->|provide| Fns
    Hub -->|keeps record of| Runs[Every call is a run]
    Hub -->|approves| Changes[Changes to fns, tables, files]
    Changes -->|wait for| Approvals
    Hub -->|maps where| Data
    Data -->|queried by| Fns
    Schedules -->|run as the person| Fns
    Schedules -->|notify| Person
    Hub -->|turns on/off| Systems`;

/** A diagram big enough that laying it out takes a while. */
const BIG = ['flowchart TD', ...Array.from({ length: 80 }, (_, i) => `  N${String(i)}[Step ${String(i)} of the plan] -->|then| N${String(i + 1)}[Step ${String(i + 1)}]\n  N${String(i)} --> N${String((i * 7) % 80)}`)].join('\n');

/** The longest this thread was held (beyond the timer's own period) while `work` ran. */
async function worstHold(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 10); last = now; }, 10);
  try {
    await work();
    await new Promise((done) => setTimeout(done, 30));
  } finally {
    clearInterval(timer);
  }
  return worst;
}

describe('rendering in the worker', () => {
  const pool = new RenderPool({ entry: ENTRY, timeout: 120_000, revive });
  beforeAll(() => { useRenderPool(pool, 120_000); });
  afterAll(async () => { useRenderPool(undefined, 60_000); await pool.close(); });

  it('keeps this thread answering while a diagram is checked, laid out, drawn and typeset', async () => {
    const checker = new MermaidChecker(120_000);
    let checked: unknown;
    let svg = '';
    let pdf = 0;
    const hold = await worstHold(async () => {
      checked = await checker.warm(); // Mermaid's load: seconds of held thread when it ran here
      checked = await checker.check(INCIDENT);
      svg = await drawPure(BIG);
      await svgToPng(svg, { width: 2400 });
      pdf = (await compileTypst(`= Plan\n\n${'A line of the plan. '.repeat(2000)}`)).pages;
    });
    expect(checked).toEqual({ ok: true, type: 'flowchart-v2' });
    expect(svg).toContain('<svg');
    expect(pdf).toBeGreaterThan(1);
    // the link's heartbeat allows 15 s; a free thread answers within a fraction of a second even on a loaded machine
    expect(hold).toBeLessThan(500);
  }, 300_000);

  it('gives a failed compile back as TypstFailed, with its problems', async () => {
    await expect(compileTypst('#let x = (')).rejects.toBeInstanceOf(TypstFailed);
  }, 120_000);
});

describe('a job over its time limit', () => {
  it('is stopped with a plain error, and the next job gets a fresh worker', async () => {
    const pool = new RenderPool({ entry: ENTRY, timeout: 120_000, revive });
    try {
      await expect(pool.run('drawPure', [BIG], { timeout: 1, late: 'Drawing the diagram took too long.' })).rejects.toEqual(new RenderTimedOut('Drawing the diagram took too long.'));
      expect(await pool.run('drawPure', ['flowchart LR\n  A --> B'], { late: 'late' })).toContain('<svg');
    } finally {
      await pool.close();
    }
  }, 120_000);

});
