/**
 * An api fn's two programs on the shared runtime (`@fnloom/sdk/program`): the request program must give an
 * `api/HttpRequest` whose method is written literally (so the fn's mode is known before it runs) with at most one body
 * slot; the output program reads `response` (an `api/HttpResponse` whose body is `responseType`) and gives the fn's
 * result. Absent an output program, the response body is the result.
 */
import type { ExprDef, Type, TypeDef } from '@aeye/gin';
import { isGinExprDef, Json, type QualifiedName } from '@fnloom/core';
import { HttpMethod, type ApiFnSpec, type ApiService, type HttpExchange } from '../shared/services.ts';
import { checkProgram, runProgram, type ProgramCheck, type ProgramScope , type ProgramLimitsValue } from '@fnloom/sdk/program';
import { ginAs } from '@fnloom/sdk';
import { HttpRequest, HttpResponse } from '../shared/http.ts';
import { prepare, RequestRefused, revealRequest, send, unecho, withStandIns, type SendCtx } from './http.ts';

/** The request type's name, as programs spell it. */
export const REQUEST_TYPE = 'api/HttpRequest';
/** The name the output program reads the response by. */
export const RESPONSE_SCOPE = 'response';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every `new api/HttpRequest` payload in a program. */
function requestPayloads(def: unknown): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (!isRecord(node)) return;
    const type = node['type'];
    const value = node['value'];
    if (node['kind'] === 'new' && isRecord(type) && type['name'] === REQUEST_TYPE && isRecord(value)) found.push(value);
    for (const child of Object.values(node)) visit(child);
  };
  visit(def);
  return found;
}

/** The method every request the program builds agrees on, written literally; `undefined` when it isn't known. */
export function requestMethod(def: ExprDef): HttpMethod | undefined {
  const methods = requestPayloads(def).map((payload) => HttpMethod.safeParse(payload['method']));
  const first = methods[0];
  if (first === undefined || !first.success) return undefined;
  return methods.every((method) => method.success && method.data === first.data) ? first.data : undefined;
}

/** What a request with this method does: GET and HEAD read; DELETE deletes; the others write. */
export function modeOf(method: HttpMethod | undefined): 'read' | 'write' | 'delete' {
  if (method === 'GET' || method === 'HEAD') return 'read';
  return method === 'DELETE' ? 'delete' : 'write';
}

/**
 * An api fn as people read it on its page: the method and service it sends to, the request program, and the output
 * program (or that the result is the response body). Absent when the request program does not parse.
 */
export function readableApi(check: Pick<ApiCheck, 'method' | 'request' | 'output'>, service: string): string | undefined {
  if (check.request.code === undefined) return undefined;
  const sends = `// Sends ${check.method ?? 'a request'} to the ${service} service:`;
  const output = check.output?.code === undefined ? '// The result is the response body.' : `// The result, read from \`response\`:\n${check.output.code}`;
  return `${sends}\n${check.request.code}\n\n${output}`;
}

/** Problems with the bodies the program writes literally: each sets exactly one slot. */
function bodyProblems(def: ExprDef): string[] {
  return requestPayloads(def).flatMap((payload) => {
    // the body as written: a literal `new api/HttpBody` (the strict form) or a bare object of slots
    const written = payload['body'];
    const body = isRecord(written) && written['kind'] === 'new' && isRecord(written['type']) && written['type']['name'] === 'api/HttpBody' ? written['value'] : written;
    if (!isRecord(body) || isGinExprDef(body)) return [];
    const slots = Object.keys(body);
    return slots.length === 1 ? [] : [`request: set exactly one body slot (json, form, multipart, text or binary); this body sets ${slots.length === 0 ? 'none' : slots.join(' and ')}. The slot you set is the wire encoding.`];
  });
}

/** The `response` an output program reads: `HttpResponse` with its body typed by `responseType`. */
export function responseType(program: ProgramScope, body: TypeDef): Type {
  const response = ginAs(HttpResponse).toJSON();
  return program.parse({ ...response, props: { ...response.props, body: { type: body } } });
}

/** What an api fn's check found: its problems, the method, and each program's check. */
export interface ApiCheck {
  readonly problems: string[];
  readonly method: HttpMethod | undefined;
  readonly request: ProgramCheck;
  readonly output: ProgramCheck | undefined;
  /** Every fn either program calls. */
  readonly calls: QualifiedName[];
}

/** The parts of an api fn its check reads. */
export type ApiPrograms = Pick<ApiFnSpec, 'args' | 'returns' | 'request' | 'responseType' | 'output'>;

/** Check both programs, the literal method and the body slots (`readable` false: no gin code written, as a run checks). */
export function checkApi(program: ProgramScope, spec: ApiPrograms, options: { readonly readable?: boolean } = {}): ApiCheck {
  const readable = options.readable ?? true;
  const problems: string[] = [];
  if (spec.args.name !== 'obj') problems.push('args must be an obj type.');
  const request = checkProgram(program, spec.request, { args: spec.args, returns: { name: REQUEST_TYPE }, label: 'request', readable });
  problems.push(...request.problems);
  const method = requestMethod(spec.request);
  if (method === undefined) problems.push('request: write `method` literally (GET, POST, PUT, PATCH, DELETE, HEAD or OPTIONS) in the api/HttpRequest it gives, the same in every branch: a computed method can\'t be approved before it runs. Two methods are two fns.');
  problems.push(...bodyProblems(spec.request));
  let output: ProgramCheck | undefined;
  if (spec.output === undefined) {
    if (spec.responseType !== undefined && !program.parse(spec.returns).compatible(program.parse(spec.responseType))) {
      problems.push('Without an output program the response body is the result, so responseType must fit the declared result: add an output program, or make them one type.');
    }
  } else if (spec.responseType === undefined) {
    problems.push('output: give responseType, the type of response.body the output program reads.');
  } else {
    output = checkProgram(program, spec.output, { args: spec.args, returns: spec.returns, owned: new Map([[RESPONSE_SCOPE, responseType(program, spec.responseType)]]), label: 'output', readable });
    problems.push(...output.problems);
  }
  return { problems, method, request, output, calls: [...new Set([...request.calls, ...(output?.calls ?? [])])] };
}

/** What running an api fn needs: its checked programs, the service, the run's sending context and its fn calls. */
export interface ApiRun {
  readonly program: ProgramScope;
  readonly spec: ApiPrograms;
  readonly check: ApiCheck;
  readonly service: ApiService;
  readonly send: SendCtx;
  readonly call: (fn: QualifiedName, args: Json) => Promise<Json>;
  /** How far its programs may go, as the api config sets it (the machine's when absent). */
  readonly limits?: ProgramLimitsValue | undefined;
}

/** What one api fn run gave: the exchange, and the result (absent when the request was only prepared). */
export interface ApiOutcome {
  readonly exchange: HttpExchange;
  readonly result?: Json | undefined;
}

/**
 * Run an api fn: the request program with these args, the request prepared (under the base URL, signed), and, unless
 * `prepareOnly`, sent and mapped by the output program (else the body, checked against the result type).
 */
export async function runApi(run: ApiRun, args: Json, options: { prepareOnly?: boolean } = {}): Promise<ApiOutcome> {
  const { program, spec, check } = run;
  if (check.request.expr === undefined) throw new Error('The request program does not parse.');
  const built = await runProgram({ program, expr: check.request.expr, args: spec.args, returns: { name: REQUEST_TYPE }, calls: check.request.calls, call: run.call, signal: run.send.signal, limits: run.limits }, args);
  const request = HttpRequest.parse(built);
  // the fn's mode (and so its approval) came from the method written literally; a program that changed it after (a `set`
  // on the request) would send a write or a delete as a read, so it is never sent
  if (request.method !== check.method) {
    throw new RequestRefused(`The request was checked as ${check.method ?? 'no method'} but built as ${request.method}: the method is written once, literally, and never changed.`);
  }
  // a request only prepared (never sent) shows its vault placeholders as they are: no value is read for it
  if (options.prepareOnly === true) return { exchange: (await prepare(withStandIns(request), withStandIns(run.service), run.send)).exchange };
  // what is sent carries the values; the exchange shown (the trace, the result's) has each put back as its placeholder
  const revealed = await revealRequest(request, run.service, run.send);
  const outgoing = await prepare(revealed?.request ?? request, revealed?.service ?? run.service, run.send);
  const sent = await send({ ...outgoing, exchange: unecho(outgoing.exchange, revealed?.echoes) }, run.service, run.send, revealed?.echoes);
  if (spec.output === undefined || check.output?.expr === undefined || spec.responseType === undefined) {
    return { exchange: sent.exchange, result: Json.parse(program.parse(spec.returns).parse(sent.response.body).encodeLogical()) };
  }
  const response = responseType(program, spec.responseType).parse(sent.response);
  const result = await runProgram({
    program, expr: check.output.expr, args: spec.args, returns: spec.returns, calls: check.output.calls, call: run.call, signal: run.send.signal, owned: { [RESPONSE_SCOPE]: response }, limits: run.limits,
  }, args);
  return { exchange: sent.exchange, result };
}
