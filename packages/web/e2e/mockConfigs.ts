/**
 * Systems' config pages on the mock hub (`MockHubOptions.configs`), for screenshots of each system's config in each
 * state: the system as the admin pages list it (its real config type), its review (its client build and config
 * component, approved), the built client the page loads it from (`/clients/<system>/<hash>/<entry>`), and what its
 * config actions answer. A script sets each system's state before a shot (`POST /api/mock-config`): its saved config
 * (none for a first run) and its config actions' answers, a result, a failure, or results by input.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { reject } from '@ayepi/core';
import { Json, SystemName, type SystemReview, type SystemView } from '@fnloom/core';
import { z } from 'zod';

/** What a config action answers: a result, a failure in words (with its HTTP status), or results by input. */
export const MockActionAnswer: z.ZodType<MockActionAnswer> = z.lazy(() => z.union([
  z.object({ result: Json }),
  z.object({ error: z.string(), status: z.number().int().optional() }),
  z.object({ cases: z.array(z.object({ input: Json, answer: MockActionAnswer })), otherwise: MockActionAnswer.optional() }),
]));
export type MockActionAnswer =
  | { readonly result: Json }
  | { readonly error: string; readonly status?: number | undefined }
  | { readonly cases: readonly { readonly input: Json; readonly answer: MockActionAnswer }[]; readonly otherwise?: MockActionAnswer | undefined };

/** One system's state for a shot: its saved config (`null`: none yet, a first run) and its config actions' answers. */
export const MockConfigState = z.object({
  system: SystemName,
  config: Json,
  actions: z.record(z.string(), MockActionAnswer).optional(),
});
export type MockConfigState = z.infer<typeof MockConfigState>;

/** A system whose config page the mock serves. */
export interface MockConfigSystem {
  readonly view: SystemView;
  readonly review: SystemReview;
  /** Its built client entry on disk, when it draws its own config (served at the review's client URL). */
  readonly client?: string | undefined;
}

/** Where a script sets a system's state (under `/api`, which the web app's server sends to the hub). */
export const MOCK_CONFIG_STATE = '/mock-config';

/** Whether `input` has every part of `wanted` (a case matches on the parts it names). */
function matches(input: unknown, wanted: unknown): boolean {
  if (typeof wanted !== 'object' || wanted === null) { return input === wanted; }
  if (Array.isArray(wanted)) { return Array.isArray(input) && wanted.length === input.length && wanted.every((item, at) => matches(input[at], item)); }
  if (typeof input !== 'object' || input === null) { return false; }
  return Object.entries(wanted).every(([key, value]) => matches(Reflect.get(input, key), value));
}

/** The systems' config pages and their states. */
export class MockConfigs {
  readonly systems: readonly MockConfigSystem[];
  readonly #actions = new Map<string, Readonly<Record<string, MockActionAnswer>>>();

  constructor(systems: readonly MockConfigSystem[]) {
    this.systems = systems;
  }

  /** The built client a URL asks for (`/clients/<system>/<hash>/<entry>`), when it is one of these systems'. */
  clientFile(url: string): string | undefined {
    const path = url.split('?')[0] ?? '';
    const found = this.systems.find((s) => s.client !== undefined && s.review.manifest.client !== undefined
      && path === `/clients/${s.view.name}/${s.review.manifest.client.hash}/${s.review.manifest.client.entry}`);
    return found?.client;
  }

  /** Keep a system's config actions' answers; the caller sets its saved config. */
  setActions(system: SystemName, actions: Readonly<Record<string, MockActionAnswer>>): void {
    this.#actions.set(system, actions);
  }

  /** What one of a system's config actions answers now; a failure is thrown as the hub would refuse it. */
  answer(system: SystemName, action: string, input: Json): Json {
    const known = this.#actions.get(system)?.[action];
    if (known === undefined) { throw reject(409, 'SYSTEM_OFFLINE', `${system} isn't connected, so it can't check this now.`); }
    return this.#settle(known, input, system, action);
  }

  #settle(answer: MockActionAnswer, input: Json, system: SystemName, action: string): Json {
    if ('result' in answer) { return answer.result; }
    if ('error' in answer) { throw reject(answer.status ?? 409, 'MOCK_REFUSED', answer.error); }
    const found = answer.cases.find((one) => matches(input, one.input));
    const next = found?.answer ?? answer.otherwise;
    if (next === undefined) { throw reject(404, 'NOT_FOUND', `${system}/${action} has no answer for that.`); }
    return this.#settle(next, input, system, action);
  }

  /**
   * Serve a request that is the configs' own: a built client, or a script setting a system's state (`set` applies the
   * saved config). Answers whether it was.
   */
  serve(req: IncomingMessage, res: ServerResponse, set: (state: MockConfigState) => void): boolean {
    const url = req.url ?? '/';
    const file = this.clientFile(url);
    if (file !== undefined && existsSync(file)) {
      res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'text/javascript' });
      res.end(readFileSync(file));
      return true;
    }
    if (url !== MOCK_CONFIG_STATE || req.method !== 'POST') { return false; }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    req.on('end', () => {
      const parsed = MockConfigState.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (!parsed.success || !this.systems.some((s) => s.view.name === parsed.data.system)) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end(parsed.success ? `no config page for ${parsed.data.system}` : parsed.error.message);
        return;
      }
      this.setActions(parsed.data.system, parsed.data.actions ?? {});
      set(parsed.data);
      res.writeHead(204);
      res.end();
    });
    return true;
  }
}
