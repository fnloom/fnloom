/**
 * The api executor: one `HttpRequest` a program built, sent to its service. The url is kept under the base URL, the
 * service's headers and auth are added (a program never sees a credential), params and bodies are encoded by their
 * slot, and the response is read as JSON or text, or kept as a file in the hub when it is binary or past `maxBody`.
 * What happened is an `HttpExchange` with the credentials masked.
 */
import { randomUUID } from 'node:crypto';
import { accountLabel, credentialHeaders, maskHeaders, readCredentials, secretHeaderNames, type RemoteCredentials } from '@fnloom/sdk';
import { followRedirects, type FollowedResponse, type PinnedConnect } from '@fnloom/sdk/server';
import { Json, placeholdersIn, vaultPlaceholder, vaultText, withPlaceholders, type ConnectionAccount, type ContentRef, type ResourceUri } from '@fnloom/core';
import type { VaultReader } from '@fnloom/sdk';
import type { ApiService, HttpExchange } from '../shared/services.ts';
import { z } from 'zod';
import { HttpRequest, type HttpParam } from '../shared/http.ts';
import type { AddressCheck } from './guard.ts';

/** Why a request was not sent: it leaves the base URL, its body is not one slot, or there is no credential. */
export class RequestRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestRefused';
  }
}

/** Nobody's credential is there to sign with: the request is right, the person (or an admin) has not connected. */
export class NoCredential extends RequestRefused {
  constructor(message: string) {
    super(message);
    this.name = 'NoCredential';
  }
}

/** The service answered outside 2xx. */
export class ResponseFailed extends Error {
  readonly exchange: HttpExchange;

  constructor(exchange: HttpExchange) {
    const status = exchange.response?.status ?? 0;
    super(`The service answered ${String(status)}: ${JSON.stringify(exchange.response?.body ?? '').slice(0, 300)}`);
    this.name = 'ResponseFailed';
    this.exchange = exchange;
  }
}

/** What sending needs from the run: fetch, the person's connection, files to keep a file response, resource bytes. */
export interface SendCtx {
  /** How a checked request is sent: to the address the guard checked (aeye's `pinnedConnect()`, `ApiDeps.connect`). */
  readonly connect: PinnedConnect;
  readonly signal: AbortSignal;
  /** The run's connection to the service (the person's own, or the one an admin shares), as the hub sent it. */
  readonly credentials: Json | undefined;
  /** Keep bytes as a file in the hub; its ref. */
  keep(bytes: Uint8Array, mime: string): Promise<ContentRef>;
  /** A resource's raw bytes (a multipart file part or a binary body), sent unconverted. */
  bytes(uri: ResourceUri): Promise<Uint8Array<ArrayBuffer>>;
  /** The redirects one request follows; each must stay under the base URL, so a credential never leaves it. */
  readonly maxRedirects: number;
  /** The service's address check (`ServiceGuard`), run before every hop: no private address unless an admin allowed it. */
  readonly guard: AddressCheck;
  /**
   * The hub's vault, as the run's person (`ctx.vault`): a placeholder (`⟦vault:<name>⟧`) in the request or the service's
   * headers is swapped for its value just before sending, the hub checking the person may use it and that the host is
   * on its hosts. Absent: a request naming one is refused.
   */
  readonly vault?: Pick<VaultReader, 'read'> | undefined;
}

/** What a request with vault placeholders sends: the request and service with the values in, and how to mask an echo. */
export interface Revealed {
  readonly request: HttpRequest;
  readonly service: ApiService;
  /** Each value's text and the placeholder it goes back to, should the response echo it. */
  readonly echoes: ReadonlyMap<string, string>;
}

/**
 * The request with every vault placeholder in it (and in the service's headers) replaced by its value, read from the hub
 * for the host it goes to; undefined when there is none. Refused before anything is sent when the hub refuses one (the
 * person may not use it, the host is not on its list, it has no value).
 */
export async function revealRequest(request: HttpRequest, service: ApiService, ctx: Pick<SendCtx, 'vault'>): Promise<Revealed | undefined> {
  const names = placeholdersIn([request, service.headers ?? {}]);
  if (names.length === 0) return undefined;
  if (ctx.vault === undefined) throw new RequestRefused(`The request names vault entries (${names.join(', ')}), which can't be read here.`);
  const host = serviceUrl(service.baseUrl, request.url).hostname;
  let values: Readonly<Record<string, Json>>;
  try {
    ({ values } = await ctx.vault.read(names, { host }));
  } catch (error) {
    throw new RequestRefused(`The vault refused: ${error instanceof Error ? error.message : String(error)}`);
  }
  const texts = new Map<string, string>();
  for (const name of names) {
    const value = values[name];
    if (value === undefined) throw new RequestRefused(`The vault entry ${name} has no value for this run.`);
    texts.set(name, vaultText(value));
  }
  const fill = (value: Json): Json => withPlaceholders(value, (name) => texts.get(name));
  const headers = service.headers === undefined ? undefined : Json.parse(fill(service.headers));
  return {
    request: HttpRequest.parse(fill(Json.parse(request))),
    service: headers === undefined ? service : { ...service, headers: z.record(z.string(), z.string()).parse(headers) },
    // a short plain value (a region) would mangle ordinary text: only a value long enough to be a secret is masked back
    echoes: new Map([...texts].filter(([, text]) => text.length >= 8).map(([name, text]) => [text, vaultPlaceholder(name)])),
  };
}

/**
 * A request (or service) with each vault placeholder written as plain ASCII (`[vault:<name>]`), for a request only
 * prepared to be shown: a header can't carry the placeholder's brackets, and no value is read for it.
 */
export function withStandIns<T extends HttpRequest | ApiService>(value: T): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- placeholders are replaced in strings only: the shape is kept
  return withPlaceholders(Json.parse(value), (name) => `[vault:${name}]`) as unknown as T;
}

/** Text with every echoed value (as it is, or JSON-escaped) put back as its placeholder. */
function unechoText(text: string, echoes: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [value, placeholder] of echoes) {
    if (value.length === 0) continue;
    out = out.split(value).join(placeholder);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) out = out.split(escaped).join(placeholder);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out = out.split(encoded).join(placeholder);
  }
  return out;
}

/** A value with every echoed secret in its strings put back as its placeholder. */
export function unecho<T>(value: T, echoes: ReadonlyMap<string, string> | undefined): T {
  if (echoes === undefined || echoes.size === 0) return value;
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') return unechoText(node, echoes);
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, item]) => [unechoText(key, echoes), visit(item)]));
    return node;
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- strings stay strings: the shape is kept
  return visit(value) as T;
}

/** The base URL a connection's credentials were given for, kept beside them. */
const BoundTo = z.object({ baseUrl: z.string() });

/**
 * A service's credentials as its connection keeps them: the token or header values, and the base URL they were given
 * for. A request signs only while the service still has that base URL, so a service whose URL is changed afterwards
 * (by anyone who may edit its record) never carries someone's token to the new host: they connect again.
 */
export function boundCredentials(credentials: RemoteCredentials, service: Pick<ApiService, 'baseUrl'>): Json {
  return Json.parse({ ...credentials, baseUrl: service.baseUrl });
}

/** The account a connection to a service shows: the service, and which token (never the token itself). */
export function serviceAccount(credentials: RemoteCredentials, service: Pick<ApiService, 'label'>): ConnectionAccount {
  return { label: service.label, detail: accountLabel(credentials) };
}

/**
 * The headers the service's auth adds, from the run's connection to it: the person's own, or the one an admin set for
 * everyone (`keyConnectOf`). `NoCredential` when there is none, or it was given for another base URL.
 */
export function authHeaders(service: ApiService, credentials: Json | undefined): Record<string, string> {
  const auth = service.auth;
  if (auth.kind === 'none') return {};
  const read = credentials === undefined ? undefined : readCredentials(credentials);
  if (read === undefined) {
    throw new NoCredential(auth.per === 'person'
      ? `Connect to ${service.label} first, on your connections page.`
      : `${service.label} has no sign-in yet: an admin sets it for everyone on the connections page.`);
  }
  const bound = BoundTo.safeParse(credentials);
  if (!bound.success || bound.data.baseUrl !== service.baseUrl) {
    throw new NoCredential(`${service.label}'s base URL changed since its sign-in was set: connect to it again on the connections page.`);
  }
  return credentialHeaders(read);
}

/** The base URL's path, ending in a slash. */
function basePath(base: URL): string {
  return base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
}

/** Whether an absolute URL is under the base URL: its origin, and a path within the base path. */
export function underBase(baseUrl: string, target: URL): boolean {
  const base = new URL(baseUrl);
  return target.origin === base.origin && (`${target.pathname}/`).startsWith(basePath(base));
}

/** The request's URL under the base URL; refused when it is absolute or climbs out of the base path. */
export function serviceUrl(baseUrl: string, url: string): URL {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) throw new RequestRefused(`The url must be relative to the service's base URL (${baseUrl}), not ${url}.`);
  const base = new URL(baseUrl);
  const target = new URL(`${basePath(base)}${url.replace(/^\/+/, '')}`, base.origin);
  if (!underBase(baseUrl, target)) throw new RequestRefused(`${url} leaves the service's base URL (${baseUrl}).`);
  return target;
}

/** A param value as text pieces, by its style. */
function encodeParam(param: HttpParam): Array<[string, string]> {
  const { key, value } = param;
  const style = param.style ?? 'form';
  const explode = param.explode ?? true;
  const text = (item: Json): string => (typeof item === 'string' ? item : JSON.stringify(item));
  if (style === 'json') return [[key, JSON.stringify(value)]];
  if (Array.isArray(value)) {
    if (style === 'form' && explode) return value.map((item) => [key, text(item)]);
    const separator = style === 'spaceDelimited' ? ' ' : style === 'pipeDelimited' ? '|' : ',';
    return [[key, value.map(text).join(separator)]];
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    if (style === 'deepObject') return entries.map(([field, item]) => [`${key}[${field}]`, text(item)]);
    return explode ? entries.map(([field, item]) => [field, text(item)]) : [[key, entries.flatMap(([field, item]) => [field, text(item)]).join(',')]];
  }
  return [[key, value === null ? '' : text(value)]];
}

/** The one body slot a request sets, or why it isn't one. */
export function bodySlot(request: HttpRequest): string | undefined {
  const body = request.body;
  if (body === undefined) return undefined;
  const set = Object.entries(body).filter(([, value]) => value !== undefined).map(([key]) => key);
  if (set.length !== 1) throw new RequestRefused(`Set exactly one body slot (json, form, multipart, text or binary): this body sets ${set.length === 0 ? 'none' : set.join(' and ')}.`);
  return set[0];
}

/** The request as sent: its URL, its init, and the exchange as shown (credentials masked). */
export interface Prepared {
  readonly url: URL;
  readonly init: RequestInit;
  readonly exchange: HttpExchange;
}

/** Build the request: the URL with its params, the headers (the service's, the program's, then the auth), the body. */
export async function prepare(request: HttpRequest, service: ApiService, ctx: Pick<SendCtx, 'credentials' | 'bytes'>): Promise<Prepared> {
  const url = serviceUrl(service.baseUrl, request.url);
  for (const param of request.params ?? []) for (const [key, value] of encodeParam(param)) url.searchParams.append(key, value);
  const auth = authHeaders(service, ctx.credentials);
  const headers = new Headers();
  for (const [key, value] of Object.entries(service.headers ?? {})) headers.set(key, value);
  for (const header of request.headers ?? []) headers.append(header.key, header.value);
  for (const [key, value] of Object.entries(auth)) headers.set(key, value);
  const slot = bodySlot(request);
  const body = request.body;
  let sent: BodyInit | undefined;
  let shown: string | undefined;
  if (body !== undefined && slot === 'json') {
    sent = JSON.stringify(body.json);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    shown = `json ${sent.slice(0, 500)}`;
  } else if (body?.form !== undefined) {
    const form = new URLSearchParams();
    for (const param of body.form) for (const [key, value] of encodeParam(param)) form.append(key, value);
    sent = form;
    shown = `form ${form.toString().slice(0, 500)}`;
  } else if (body?.multipart !== undefined) {
    const form = new FormData();
    for (const part of body.multipart) {
      if (part.resource === undefined && part.filename === undefined) { form.append(part.name, part.value ?? ''); continue; }
      // a file part is the resource's bytes as they are: reading it as text would break an image, a PDF or a zip
      const content: BlobPart = part.resource === undefined ? (part.value ?? '') : await ctx.bytes(part.resource);
      form.append(part.name, new Blob([content], { type: part.contentType ?? 'application/octet-stream' }), part.filename ?? part.name);
    }
    // the boundary is made when it is sent: a content-type of the program's would lose it
    headers.delete('content-type');
    sent = form;
    shown = `multipart ${body.multipart.map((part) => part.resource ?? part.name).join(', ')}`;
  } else if (body?.text !== undefined) {
    sent = body.text;
    if (!headers.has('content-type')) headers.set('content-type', 'text/plain');
    shown = `text ${body.text.slice(0, 500)}`;
  } else if (body?.binary !== undefined) {
    sent = await ctx.bytes(body.binary);
    if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
    shown = `binary ${body.binary}`;
  }
  const secret = new Set([...secretHeaderNames(service.auth), ...Object.keys(auth).map((key) => key.toLowerCase())]);
  const exchange: HttpExchange = {
    method: request.method,
    url: url.toString(),
    headers: Object.entries(maskHeaders(Object.fromEntries(headers.entries()), secret)).map(([key, value]) => ({ key, value })),
    ...(shown === undefined ? {} : { body: shown }),
  };
  return { url, init: { method: request.method, headers, ...(sent === undefined ? {} : { body: sent }) }, exchange };
}

/** Whether a content type is read as text. */
function textual(type: string): boolean {
  return /^text\/|json|xml|javascript|x-www-form-urlencoded/i.test(type);
}

/** What `send` gives: the exchange with its response, and the response as the output program reads it. */
export interface Sent {
  readonly exchange: HttpExchange;
  readonly response: { readonly status: number; readonly headers: Array<{ key: string; value: string }>; readonly body: Json };
}

/**
 * Send a prepared request, following redirects by hand (the SDK's `followRedirects`): every hop, the first too, must
 * stay under the base URL, since fetch would carry the service's credential headers to any host a redirect names, and
 * pass the service's address check, so no hop reaches a private address unless an admin allowed it. Only a GET or HEAD
 * follows one; a request that changes something is never sent twice.
 */
async function follow(prepared: Prepared, service: ApiService, ctx: SendCtx, signal: AbortSignal): Promise<FollowedResponse> {
  const reads = prepared.init.method === 'GET' || prepared.init.method === 'HEAD';
  return await followRedirects(prepared.url.href, { ...prepared.init, signal }, {
    connect: ctx.connect,
    redirects: reads ? ctx.maxRedirects : 0,
    async check(url, checking) {
      if (!underBase(service.baseUrl, url)) { throw new RequestRefused(`The service redirected to ${url.href}, outside its base URL (${service.baseUrl}).`); }
      return await ctx.guard.check(url, checking);
    },
    problems: {
      noLocation: (at) => new RequestRefused(`The service at ${at.href} redirected without saying where.`),
      tooMany: (start, limit) => new RequestRefused(reads ? `${start.href} redirected more than ${String(limit)} times.` : `${start.href} redirected a ${prepared.init.method ?? 'request'}, which is not sent again.`),
    },
  });
}

/** Send a prepared request within the service's timeout; a non-2xx answer throws `ResponseFailed`. */
export async function send(prepared: Prepared, service: ApiService, ctx: SendCtx, echoes?: ReadonlyMap<string, string>): Promise<Sent> {
  const started = Date.now();
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(service.timeout)]);
  const { response: answer, url } = await follow(prepared, service, ctx, signal);
  const type = answer.headers.get('content-type') ?? '';
  const bytes = new Uint8Array(await answer.arrayBuffer());
  let body: Json;
  if (textual(type) && bytes.length <= service.maxBody) {
    const text = new TextDecoder().decode(bytes);
    body = /json/i.test(type) && text.trim() !== '' ? parseJson(text) : text;
  } else if (bytes.length === 0) {
    body = null;
  } else {
    const ref = await ctx.keep(bytes, type === '' ? 'application/octet-stream' : type);
    body = { content: { hash: ref.hash, size: ref.size, mime: ref.mime } };
  }
  const headers = [...answer.headers.entries()].map(([key, value]) => ({ key, value }));
  // a service that echoes a vault value it was sent (httpbin, an error quoting the key): the trace (logged, shown, a
  // failure's message) has it back as its placeholder; the response the fn gives back is as it came, and the hub's guard
  // masks it there, with a warning on the run and the echo counted
  const exchange: HttpExchange = unecho({ ...prepared.exchange, ...(url === prepared.url ? {} : { url: url.toString() }), response: { status: answer.status, headers, body, ms: Date.now() - started } }, echoes);
  if (answer.status < 200 || answer.status > 299) throw new ResponseFailed(exchange);
  return { exchange, response: { status: answer.status, headers, body } };
}

/** A JSON body, or its text when it is not JSON after all. */
function parseJson(text: string): Json {
  try {
    const parsed = Json.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : text;
  } catch {
    return text;
  }
}

/** A name for a file response kept in the system's files. */
export function responseFile(): string {
  return `responses/${randomUUID()}`;
}
