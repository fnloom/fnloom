/**
 * Where heavy rendering runs: in the render worker once the system has started one (`useRenderPool`, serve.ts), so
 * the system's own thread keeps answering the hub while Mermaid loads and parses, a diagram is laid out, a picture
 * drawn or a document typeset; else on this thread (tests, or a hub that doesn't allow the system worker threads).
 * Every job has a time limit and a plain error when it runs over (`RenderTimedOut`): in the worker the job is
 * stopped; on this thread only the wait for it can be. The worker is a thread of this process, so it keeps the system
 * answering but doesn't shield it: a job that runs out of memory or crashes in native code ends the system, which the
 * hub starts again. Files from outside are read in processes of their own instead (`import/offload.ts`).
 */
import { z } from 'zod';
import { checkMermaidHere, type MermaidCheck } from '../mermaid/check.ts';
import { drawPure as drawPureHere } from '../mermaid/draw.ts';
import { svgToPngHere, type Png } from './png.ts';
import { RenderTimedOut, type JobError, type RenderPool } from './pool.ts';
import { colorCodeHere, compileTypstHere, TypstFailed, type CodeBlock, type CodePiece, type TypstOutput } from './typst.ts';

let pool: RenderPool | undefined;
/** How long a drawing or compile may take (ms): `ARTIFACTS_RENDER_TIMEOUT`. */
let limit = 60_000;

/** Send jobs to this worker pool from now on (undefined: run them here again), with this time limit. */
export function useRenderPool(next: RenderPool | undefined, timeout?: number): void {
  pool = next;
  if (timeout !== undefined) { limit = timeout; }
}

const Problem = z.object({ message: z.string(), line: z.number().exactOptional(), severity: z.enum(['error', 'warning']) });
const Bytes = z.instanceof(Uint8Array);
const Pieces = z.array(z.array(z.object({ text: z.string(), color: z.string().exactOptional() })));
const Check = z.union([z.object({ ok: z.literal(true), type: z.string() }), z.object({ ok: z.literal(false), message: z.string(), line: z.number().exactOptional() })]);
const PngValue = z.object({ bytes: Bytes, width: z.number(), height: z.number() });
const TypstValue = z.object({ pdf: Bytes, pages: z.number(), svgs: z.array(z.string()), warnings: z.array(Problem) });

/** A worker's error answer as an error again: a failed Typst compile as `TypstFailed`, with its problems. */
export function reviveRenderError(error: JobError): Error {
  const problems = z.array(Problem).safeParse(error.problems);
  if (error.name === 'TypstFailed' && problems.success) { return new TypstFailed(problems.data); }
  return Object.assign(new Error(error.message), { name: error.name });
}

/** The limit in words, for errors. */
function seconds(ms: number): string {
  return `${String(Math.round(ms / 1000))} s`;
}

/** Run a job in the worker (its answer read by `schema`), or here with the same time limit. */
async function run<T>(job: string, args: unknown[], here: () => T | Promise<T>, schema: z.ZodType<T>, limits: { timeout?: number | undefined; late: string }): Promise<T> {
  if (pool !== undefined) { return schema.parse(await pool.run(job, args, limits)); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_done, fail) => { timer = setTimeout(() => { fail(new RenderTimedOut(limits.late)); }, limits.timeout ?? limit); });
  try {
    return await Promise.race([Promise.resolve().then(here), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Parse a Mermaid diagram (Mermaid loads on the first). */
export function checkMermaid(source: string, limits: { timeout: number; late: string }): Promise<MermaidCheck> {
  return run('mermaidCheck', [source], () => checkMermaidHere(source), Check, limits);
}

/** Lay out and draw a diagram the pure renderer draws, as plain SVG. */
export function drawPure(source: string): Promise<string> {
  return run('drawPure', [source], () => drawPureHere(source), z.string(), { late: `Drawing the diagram took longer than ${seconds(limit)}, so it was stopped: make it smaller or split it.` });
}

/** Draw an SVG as a PNG (see `svgToPngHere`). */
export function svgToPng(svg: string, options: { width?: number | undefined; background?: string | undefined } = {}): Promise<Png> {
  const given = { ...(options.width === undefined ? {} : { width: options.width }), ...(options.background === undefined ? {} : { background: options.background }) };
  return run('svgToPng', [svg, given], () => svgToPngHere(svg, given), PngValue, { late: `Drawing the picture took longer than ${seconds(limit)}, so it was stopped: make it smaller.` });
}

/** Colour code as a PDF has it (see `colorCodeHere`). */
export function colorCode(blocks: readonly CodeBlock[]): Promise<CodePiece[][]> {
  return run('colorCode', [blocks], () => colorCodeHere(blocks), Pieces, { late: `Colouring the code took longer than ${seconds(limit)}, so it was stopped.` });
}

/** Compile a Typst document with these files mapped by name (see `compileTypstHere`); a failed compile throws `TypstFailed`. */
export function compileTypst(source: string, files: ReadonlyMap<string, Uint8Array> = new Map()): Promise<TypstOutput> {
  return run('compileTypst', [source, new Map(files)], () => compileTypstHere(source, files), TypstValue, { late: `Typesetting took longer than ${seconds(limit)}, so it was stopped: make it shorter or split it.` });
}
