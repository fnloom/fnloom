/**
 * The render worker's side: it runs each job it is sent (Mermaid's parse, the pure diagram renderer, resvg, Typst)
 * and posts back the value, or the error with its name and a Typst compile's problems. Started by `RenderPool` on the
 * system's entry in `RENDER_WORKER_ROLE`.
 */
import { parentPort } from 'node:worker_threads';
import { z } from 'zod';
import { checkMermaidHere } from '../mermaid/check.ts';
import { drawPure } from '../mermaid/draw.ts';
import { smallPageHere } from './page-picture.ts';
import { svgToPngHere } from './png.ts';
import type { JobAnswer } from './pool.ts';
import { compileTypstHere } from './typst.ts';

const Id = z.number().int();

/** A job as the pool sends it. */
export const JobMessage = z.discriminatedUnion('job', [
  z.object({ id: Id, job: z.literal('mermaidCheck'), args: z.tuple([z.string()]) }),
  z.object({ id: Id, job: z.literal('drawPure'), args: z.tuple([z.string()]) }),
  z.object({ id: Id, job: z.literal('svgToPng'), args: z.tuple([z.string(), z.object({ width: z.number().optional(), background: z.string().optional() })]) }),
  z.object({ id: Id, job: z.literal('smallPage'), args: z.tuple([z.instanceof(Uint8Array)]) }),
  z.object({ id: Id, job: z.literal('compileTypst'), args: z.tuple([z.string(), z.map(z.string(), z.instanceof(Uint8Array))]) }),
]);
export type JobMessage = z.infer<typeof JobMessage>;

/** Run one job here. */
async function runJob(message: JobMessage): Promise<unknown> {
  switch (message.job) {
    case 'mermaidCheck': return checkMermaidHere(message.args[0]);
    case 'drawPure': return drawPure(message.args[0]);
    case 'svgToPng': return svgToPngHere(message.args[0], message.args[1]);
    case 'smallPage': return smallPageHere(message.args[0]);
    case 'compileTypst': return compileTypstHere(message.args[0], message.args[1]);
  }
}

/** Run jobs as the pool sends them, one at a time. */
export function serveRenderJobs(): void {
  const port = parentPort;
  if (port === null) { throw new Error('The render worker runs only in a worker thread.'); }
  port.on('message', (raw: unknown) => {
    void (async (): Promise<JobAnswer> => {
      const id = Id.safeParse(Reflect.get(Object(raw), 'id')).data ?? 0;
      try {
        return { id, ok: true, value: await runJob(JobMessage.parse(raw)) };
      } catch (error) {
        const problems: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'problems') : undefined;
        return { id, ok: false, error: { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error), ...(problems === undefined ? {} : { problems }) } };
      }
    })().then((answer) => { port.postMessage(answer); });
  });
}
