/**
 * Checking Mermaid: `mermaid.parse()`, which reads every Mermaid diagram type and gives parse errors with their line.
 * Mermaid looks for a browser window when it loads (its sanitizer binds to one), so it is loaded once with a happy-dom
 * window set as the global only while it loads; the globals are taken away again at once, so nothing else in the
 * process ever sees a `window`. Mermaid loads and parses in the render worker (render/pool.ts) when the system runs one, so a
 * slow load or parse never holds the link; each check has a time limit, which stops the worker when it runs over.
 */

import { checkMermaid } from '../render/offload.ts';
import { RenderTimedOut } from '../render/pool.ts';

/** A check's outcome: the diagram type, or the parse problem with its line in the diagram (1-based). */
export type MermaidCheck = { readonly ok: true; readonly type: string } | { readonly ok: false; readonly message: string; readonly line?: number };

/** The part of Mermaid a check uses. */
interface MermaidParser {
  parse(text: string): Promise<{ diagramType: string }>;
}

/** The line a Mermaid error names ("Parse error on line 3:"), when it names one. */
export function errorLine(message: string): number | undefined {
  const found = /line (\d+)/i.exec(message);
  return found === null ? undefined : Number(found[1]);
}

/** A Mermaid error made short: its first lines, without Mermaid's long excerpt of the text. */
export function shortError(message: string): string {
  const lines = message.split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
  if (lines[0]?.startsWith('No diagram type detected') === true) {
    return 'No diagram type detected: the first line must name the type (flowchart TD, sequenceDiagram, classDiagram, stateDiagram-v2, erDiagram, gantt, pie, mindmap, timeline, journey, quadrantChart, xychart-beta, gitGraph…).';
  }
  // "Parse error on line 3:", the excerpt and its pointer, then "Expecting …, got …"
  const expecting = lines.find((line) => line.startsWith('Expecting') || line.startsWith('Unrecognized'));
  const excerpt = lines.slice(1, 3).join(' ');
  return [lines[0], excerpt === '' ? undefined : excerpt, expecting].filter((part): part is string => part !== undefined).join(' ').slice(0, 600);
}

/** Load Mermaid with a happy-dom window present only while it loads. */
async function loadMermaid(): Promise<MermaidParser> {
  // happy-dom, not jsdom: jsdom reads its own files from beside its code, which a bundled system doesn't have
  const { Window } = await import('happy-dom');
  const window = new Window();
  const names = ['window', 'document'];
  const had = new Map<string, unknown>(names.filter((name) => name in globalThis).map((name) => [name, Reflect.get(globalThis, name)]));
  Reflect.set(globalThis, 'window', window);
  Reflect.set(globalThis, 'document', window.document);
  try {
    const mermaid = (await import('mermaid')).default;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
    return mermaid;
  } finally {
    for (const name of names) {
      if (had.has(name)) { Reflect.set(globalThis, name, had.get(name)); } else { Reflect.deleteProperty(globalThis, name); }
    }
  }
}

/** Mermaid, loaded on first use in this thread. */
let loaded: Promise<MermaidParser> | undefined;

/** Parse a diagram on this thread (the render worker's job); never throws. */
export async function checkMermaidHere(source: string): Promise<MermaidCheck> {
  try {
    loaded ??= loadMermaid();
    const result = await (await loaded).parse(source);
    return { ok: true, type: result.diagramType };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const line = errorLine(text);
    return { ok: false, message: shortError(text), ...(line === undefined ? {} : { line }) };
  }
}

/** Checks Mermaid through the renderer (the worker when there is one), loading it on first use. */
export class MermaidChecker {
  readonly #timeout: number;

  constructor(timeout: number) {
    this.#timeout = timeout;
  }

  /** Parse a diagram; never throws. A check over the time limit says so. */
  check(source: string): Promise<MermaidCheck> {
    return this.#run(source, this.#timeout);
  }

  /** Load Mermaid now (seconds; minutes on a loaded machine), so a person's first check doesn't wait for it. */
  warm(): Promise<MermaidCheck> {
    return this.#run('flowchart LR\n  A --> B', Math.max(this.#timeout, 120_000));
  }

  async #run(source: string, timeout: number): Promise<MermaidCheck> {
    const late = `Checking the diagram took longer than ${String(Math.round(timeout / 1000))} s; make it smaller.`;
    try {
      return await checkMermaid(source, { timeout, late });
    } catch (error) {
      return { ok: false, message: error instanceof RenderTimedOut ? late : `The diagram couldn't be checked: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Nothing to stop here: the render worker is the system's (main.ts stops it). */
  close(): Promise<void> {
    return Promise.resolve();
  }
}
