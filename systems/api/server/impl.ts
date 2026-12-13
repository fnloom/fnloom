/**
 * The api system's implementation, one instance that authors api fns (like `code`): the `request` kind (check,
 * describe and run through the shared program runtime and the executor), `make_api` (the authoring agent in
 * `authoring.ts`), `services`, `operations`, `test_request`, and `connect` (a person's own token or header values for a
 * service, or the shared ones an admin sets for everyone). The services are records in the hub (`services.ts`), each
 * seen as the run's person sees it; api fns are the hub's; a person's credentials are the hub's secrets, sent with each
 * run that acts through a service. Every request and OpenAPI fetch goes through the service's address check (`guard.ts`).
 */
import { KindDescription, placeholdersIn, strongerMode, VaultNeed, Json, type QualifiedName, type ResourceUri, type UserInfo } from '@fnloom/core';
import { API_KIND, ApiFnSpec, type ApiService } from '../shared/services.ts';
import { CallFailed, credentialsFromForm, hub, sampleArgs, type Data, type Files, type FnCtx, type FnTypes, type KindCheckCtx, type SystemImpl } from '@fnloom/sdk';
import { calleesMode, hubProgramHost, programDefaults, kindCheckLookups, kindRunLookups, ProgramError, storedProgramScope, type ProgramLookups } from '@fnloom/sdk/program';
import { AuthoringError, systemLookup, type HostLookup } from '@fnloom/sdk/server';
import { api, HttpRequest, type ApiContract } from '../shared/index.ts';
import { ApiAuthoring, apiAuthoring } from './authoring.ts';
import { checkService, serviceList } from './config-checks.ts';
import type { ApiSettings } from './env.ts';
import { boundCredentials, NoCredential, prepare, RequestRefused, ResponseFailed, responseFile, send, serviceAccount, type SendCtx } from './http.ts';
import { operationsPage, readOperations } from './openapi.ts';
import { ServiceGuard } from './guard.ts';
import { checkApi, modeOf, readableApi, runApi, type ApiCheck } from './program.ts';
import { NoService, Services, viewerOf } from './services.ts';

/** Everything the implementation is built from. */
export interface ApiDeps {
  readonly settings: ApiSettings;
  /** How hostnames resolve for the address check (default: the machine's resolver); a seam, so tests answer without DNS. */
  readonly lookup?: HostLookup;
}

/** A payload's programs checked in the world its lookups give. */
async function checked(spec: ApiFnSpec, lookups: ProgramLookups): Promise<{ check: ApiCheck; program: Awaited<ReturnType<typeof storedProgramScope>> }> {
  const programs = [spec.request, ...(spec.output === undefined ? [] : [spec.output])];
  const types = [spec.args, spec.returns, ...(spec.responseType === undefined ? [] : [spec.responseType])];
  const program = await storedProgramScope({ types, programs }, lookups);
  return { check: checkApi(program, spec), program };
}

async function payloadProblems(spec: ApiFnSpec, ctx: KindCheckCtx): Promise<string[]> {
  return (await checked(spec, kindCheckLookups(ctx))).check.problems;
}

/** What a run brings to sending: its fetch and signal, its connection, files for a file response, resource bytes. */
interface RunSending {
  readonly fetch: typeof fetch;
  readonly signal: AbortSignal;
  readonly files: Files;
  readonly resources: { bytes(uri: ResourceUri): Promise<Uint8Array> };
  readonly connection: { credentials: Json } | undefined;
  /** The hub's vault, as the run's person: placeholders in a request are swapped for their values just before it is sent. */
  readonly vault?: SendCtx['vault'];
  /** The api config: the redirects a request follows, over the machine's. */
  readonly config?: { readonly maxRedirects?: number | undefined } | undefined;
}

/**
 * How a run sends to a service: its fetch and signal, files to keep a file response, resource bytes, and the run's
 * connection, but only when the run acts through this service (`connectedTo`): a connection to one service never
 * signs a request to another.
 */
function sendCtx(deps: ApiDeps, ctx: RunSending, service: ApiService, connectedTo: string | undefined): SendCtx {
  return {
    maxRedirects: ctx.config?.maxRedirects ?? deps.settings.FNLOOM_API_MAX_REDIRECTS,
    guard: new ServiceGuard(deps.lookup ?? systemLookup, service),
    fetch: ctx.fetch,
    signal: ctx.signal,
    ...(ctx.vault === undefined ? {} : { vault: ctx.vault }),
    credentials: connectedTo === service.name ? ctx.connection?.credentials : undefined,
    async keep(bytes) {
      const path = responseFile();
      await ctx.files.write(path, bytes);
      return ctx.files.share(path);
    },
    // a copy on its own ArrayBuffer, which fetch and Blob take as a body
    bytes: async (uri) => Uint8Array.from(await ctx.resources.bytes(uri)),
  };
}

/**
 * The vault entries an api fn sends: the ones it declares (with their hosts), and every placeholder its request program
 * writes literally (`"Bearer " + "⟦vault:openrouter_key⟧"`), a secret text unless declared otherwise.
 */
export function requestNeeds(spec: ApiFnSpec): VaultNeed[] {
  const own = spec.needs ?? [];
  const declared = new Set(own.map((need) => need.name));
  return [...own, ...placeholdersIn(spec.request).filter((name) => !declared.has(name)).map((name) => VaultNeed.parse({ name }))];
}

/** A request failure in words, for the run's failure. */
function failure(error: unknown): string | undefined {
  if (error instanceof ResponseFailed || error instanceof RequestRefused || error instanceof ProgramError || error instanceof NoService) return error.message;
  if (error instanceof CallFailed) return `A fn it calls failed: ${error.message}`;
  return undefined;
}

/** Text cut to `max` characters for an event. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** How often `auth.failed` is told per person and service, and `rate_limited` per service (ms). */
const AUTH_FAILED_EVERY = 3_600_000;
const RATE_LIMITED_EVERY = 600_000;

/** The host of a URL, or the URL itself when it can't be read. */
function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** Build the api implementation. */
export function createApiImpl(deps: ApiDeps): SystemImpl<ApiContract['defs']> {
  const lookup = deps.lookup ?? systemLookup;
  /** When each throttled event was last told, by its key. */
  const told = new Map<string, number>();
  /** Whether a throttled event may be told now (and mark it told). */
  const due = (key: string, every: number): boolean => {
    const now = Date.now();
    const last = told.get(key);
    if (last !== undefined && now - last < every) return false;
    told.set(key, now);
    return true;
  };
  /** Tell what went wrong with an api fn's request: its run fails either way. */
  const requestEvents = async (ctx: Pick<FnCtx<FnTypes>, 'emit' | 'run'>, service: string, error: unknown): Promise<void> => {
    const fn = ctx.run.fn;
    const person = ctx.run.user.id;
    if (error instanceof NoCredential) {
      await ctx.emit(api.events['credential.missing'], { fn, service, person, why: clip(error.message, 500) }, { dedupe: `${service}:${person}` });
      return;
    }
    if (error instanceof ResponseFailed) {
      const exchange = error.exchange;
      const status = exchange.response?.status ?? 0;
      const body = JSON.stringify(exchange.response?.body ?? '');
      await ctx.emit(api.events['request.failed'], { fn, service, run: ctx.run.id, method: exchange.method, host: hostOf(exchange.url), status, message: clip(body, 300) });
      if ((status === 401 || status === 403) && due(`auth:${service}:${person}`, AUTH_FAILED_EVERY)) await ctx.emit(api.events['auth.failed'], { fn, service, person, status });
      if (status === 429 && due(`rate:${service}`, RATE_LIMITED_EVERY)) {
        const retry = Number(exchange.response?.headers.find((header) => header.key.toLowerCase() === 'retry-after')?.value);
        await ctx.emit(api.events.rate_limited, { fn, service, run: ctx.run.id, ...(Number.isFinite(retry) && retry >= 0 ? { retryAfter: retry } : {}) });
      }
      return;
    }
    if (error instanceof RequestRefused) await ctx.emit(api.events['request.refused'], { fn, service, run: ctx.run.id, why: clip(error.message, 500) });
  };
  /** The services as a run's person sees them. */
  const servicesFor = (ctx: { readonly data: Data; readonly run: { readonly user: UserInfo } }) => new Services(ctx.data, viewerOf(ctx.run.user), lookup);
  return {
    // the config page's checks (`configComponent.actions`): the machine's limits, the services, and whether one answers
    actions: {
      request_defaults: () => Promise.resolve({ ...programDefaults(), maxRedirects: deps.settings.FNLOOM_API_MAX_REDIRECTS }),
      services: async (_input, ctx) => serviceList(new Services(ctx.data, { id: ctx.actor, admin: true }, lookup)),
      check_service: async (input, ctx) => {
        const service = await new Services(ctx.data, { id: ctx.actor, admin: true }, lookup).get(input.name);
        return service === undefined ? { reached: false, problem: `There is no service ${input.name}.` } : await checkService(service, { lookup, fetch: ctx.fetch });
      },
    },
    fns: {
      save_api: {
        async run(args, ctx) {
          // the hub checks the payload with the kind before keeping it
          const saved = await ctx.fns.saveFn({
            kind: API_KIND, name: args.name, description: args.description, payload: Json.parse(ApiFnSpec.parse(args.payload)), tags: ['api', ApiFnSpec.parse(args.payload).service],
            ...(args.share === undefined ? {} : { share: args.share }), ...(args.replace === true ? { replace: true } : {}),
          });
          ctx.log.info('api.saved', { fn: saved.fn, version: saved.version });
          await ctx.emit('api_fn.saved', { fn: saved.fn, service: ApiFnSpec.parse(args.payload).service, version: saved.version, how: 'save_api', by: ctx.run.user.id });
          return ctx.done({ fn: saved.fn, version: saved.version });
        },
      },
      make_api: {
        async run(args, ctx) {
          const services = servicesFor(ctx);
          const given = args.service === undefined ? undefined : await services.get(args.service);
          if (args.service !== undefined && given === undefined) return ctx.fail('caller', new NoService(args.service).message);
          const getFn = async (fn: QualifiedName) => await ctx.fns.getFn({ fn });
          const state = new ApiAuthoring({
            host: hubProgramHost(ctx, getFn),
            service: given,
            deps: {
              services: {
                find: (query) => services.find(query),
                get: (name) => services.get(name),
                add: async (input) => {
                  const added = await services.add(input);
                  ctx.log.info('api.service.added', { service: added.service.name });
                  return added;
                },
              },
              send: (service) => sendCtx(deps, ctx, service, args.service),
              async operations(service, query) {
                if (service.openapi === undefined) throw new Error(`${service.label} has no OpenAPI document set.`);
                return operationsPage(await readOperations(service.openapi, sendCtx(deps, ctx, service, undefined)), query);
              },
              getFn,
              async saveFn(save) {
                const saved = await ctx.fns.saveFn({
                  kind: API_KIND, name: save.name, description: save.description, instructions: `Asked for: ${args.request}`, payload: save.payload,
                  examples: save.examples, tags: ['api', save.service],
                });
                await ctx.emit('api_fn.saved', { fn: saved.fn, service: save.service, version: saved.version, how: 'make_api', by: ctx.run.user.id });
                return { fn: saved.fn, version: saved.version };
              },
            },
          });
          try {
            const { result } = await apiAuthoring.run(await ctx.ai(), args.request, state);
            ctx.log.info('api.authored', { fn: result.fn, reused: result.reused, service: state.service?.name ?? null });
            return ctx.done(result);
          } catch (error) {
            if (!(error instanceof AuthoringError)) throw error;
            const last = error.problems.length === 0 ? '' : ` Its last problems: ${error.problems.join(' ')}`;
            return ctx.fail('caller', `No api fn was written: ${error.message}${last} Say more exactly which service, which operation and what the result holds.`);
          }
        },
      },
      services: {
        async run(args, ctx) {
          return ctx.done(await servicesFor(ctx).find(args));
        },
      },
      operations: {
        async run(args, ctx) {
          const service = await servicesFor(ctx).get(args.service);
          if (service === undefined) return ctx.fail('caller', new NoService(args.service).message);
          if (service.openapi === undefined) return ctx.fail('caller', `${service.label} has no OpenAPI document set; an admin can add its URL to the service.`);
          try {
            return ctx.done(operationsPage(await readOperations(service.openapi, sendCtx(deps, ctx, service, undefined)), args));
          } catch (error) {
            if (error instanceof RequestRefused) return ctx.fail('caller', error.message);
            throw error;
          }
        },
      },
      test_request: {
        async run(args, ctx) {
          const service = await servicesFor(ctx).get(args.service);
          if (service === undefined) return ctx.fail('caller', new NoService(args.service).message);
          const request = HttpRequest.parse({ method: args.method ?? 'GET', url: args.url, ...(args.params === undefined ? {} : { params: args.params }), ...(args.headers === undefined ? {} : { headers: args.headers }) });
          const how = sendCtx(deps, ctx, service, args.service);
          try {
            return ctx.done((await send(await prepare(request, service, how), service, how)).exchange);
          } catch (error) {
            if (error instanceof ResponseFailed) return ctx.done(error.exchange);
            if (error instanceof NoCredential) return ctx.fail('caller', error.message, { code: 'not-connected' });
            if (error instanceof RequestRefused) return ctx.invalid(error.message);
            throw error;
          }
        },
      },
    },
    // the HTTP types have no methods; services are records
    types: { Service: {}, HttpHeader: {}, HttpParam: {}, HttpPart: {}, HttpBody: {}, HttpRequest: {}, HttpResponse: {} },
    kinds: {
      request: {
        check: (payload, ctx) => payloadProblems(ApiFnSpec.parse(payload), ctx),
        async describe(payload, ctx) {
          const spec = ApiFnSpec.parse(payload);
          const lookups = kindCheckLookups(ctx);
          const { check } = await checked(spec, lookups);
          const readable = readableApi(check, spec.service);
          const needs = requestNeeds(spec);
          // GET and HEAD read; anything else changes the service; a program that calls fns also does what they do
          const mode = strongerMode(modeOf(check.method), await calleesMode(check.calls, lookups));
          return KindDescription.parse({
            args: spec.args,
            returns: spec.returns,
            deps: check.calls.length === 0 ? [] : [...check.calls, hub.fns.fns_get.name],
            operations: { cancel: true, pause: false, undo: false, background: false },
            // a mode past read makes the hub's policies ask before it runs
            effects: { mode },
            // it acts through the person's connection to its service
            connectKey: spec.service,
            // the vault entries it sends (its own, and the placeholders its request program writes), each only to its service's host
            ...(needs.length === 0 ? {} : { needs }),
            // its args filled with sample values read off its schema
            examples: [{ args: sampleArgs(spec.args), note: `A ${check.method} request to the ${spec.service} service, with sample values: use real ones.` }],
            ...(readable === undefined ? {} : { readable: { language: 'ts', code: readable } }),
          });
        },
        async run(payload, args, ctx) {
          const spec = ApiFnSpec.parse(payload);
          const service = await servicesFor(ctx).get(spec.service);
          if (service === undefined) return ctx.fail('fatal', `${ctx.run.fn} is for the service ${spec.service}, which is gone.`);
          const { check, program } = await checked(spec, kindRunLookups(ctx));
          if (check.problems.length > 0) return ctx.fail('fatal', `${ctx.run.fn} no longer checks: ${check.problems.join(' ')}`);
          try {
            const outcome = await runApi({ program, spec, check, service, send: sendCtx(deps, ctx, service, spec.service), call: async (fn, input) => ctx.call(fn, input), limits: ctx.config.limits }, args);
            const status = outcome.exchange.response?.status;
            ctx.progress({ step: 'request', status: 'done', detail: `${outcome.exchange.method} ${outcome.exchange.url}${status === undefined ? '' : ` → ${String(status)}`}` });
            ctx.log.info('api.exchange', { method: outcome.exchange.method, url: outcome.exchange.url, status: status ?? null, headers: outcome.exchange.headers.map((header) => `${header.key}: ${header.value}`) });
            return ctx.done(outcome.result ?? null);
          } catch (error) {
            await requestEvents(ctx, spec.service, error);
            if (error instanceof NoCredential) return ctx.fail('caller', error.message, { code: 'not-connected' });
            const message = failure(error);
            if (message === undefined) throw error;
            return ctx.fail('caller', message);
          }
        },
      },
    },
    connect: {
      start(request) {
        // API services sign in with a typed token or header values (`RecordAuth`, never OAuth): there is no browser flow to start
        throw new Error(`An API service takes a typed token or header values on the connections page, not a sign-in (connection ${request.connection}).`);
      },
      async finish(request, ctx) {
        if (request.key === undefined) return { problem: 'Say which API service to connect to.' };
        // as the person connecting sees it: another person's unshared service is not there for them
        const service = await new Services(ctx.data, { id: request.owner, admin: false }, lookup).get(request.key);
        if (service === undefined) return { problem: new NoService(request.key).message };
        if (!('form' in request.answer)) return { problem: `${service.label} takes a typed token or header values, not a sign-in.` };
        // a shared token is typed by an admin for everyone (the hub lets only an admin make that connection)
        const made = credentialsFromForm(service.auth, request.answer.form, 'any');
        if ('problem' in made) return { problem: made.problem };
        return { account: serviceAccount(made.credentials, service), credentials: boundCredentials(made.credentials, service) };
      },
      disconnect: () => Promise.resolve(),
    },
  };
}

