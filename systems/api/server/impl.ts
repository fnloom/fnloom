/**
 * The api system's implementation, one instance that authors api fns (like `code`): the `request` kind (check,
 * describe and run through the shared program runtime and the executor), `make_api` (the authoring agent in
 * `authoring.ts`; given an api fn, it changes it into a new version), `services`, `operations`, `test_request`, and `connect` (a person's own token or header values for a
 * service, or the shared ones an admin sets for everyone). The services are records in the hub (`services.ts`), each
 * seen as the run's person sees it; api fns are the hub's; a person's credentials are the hub's secrets, sent with each
 * run that acts through a service. Every request and OpenAPI fetch goes through the service's address check (`guard.ts`).
 */
import { fnOfModelNameByRule, KindDescription, placeholdersIn, QualifiedName, strongerMode, VaultNeed, Json, type ResourceUri, type UserInfo } from '@fnloom/core';
import { API_KIND, ApiFnSpec, type ApiService } from '../shared/services.ts';
import { CallFailed, credentialsFromForm, EVENT_SHORT_TEXT_MAX, eventText, sampleArgs, type Data, type Files, type FnCtx, type FnTypes, type SystemImpl, type TypesOf } from '@fnloom/sdk';
import { authoringFailure, calleesMode, hubProgramHost, programDefaults, programKind, kindCheckLookups, ProgramError } from '@fnloom/sdk/program';
import { AuthoringError, pinnedConnect, systemLookup, type HostLookup, type PinnedConnect } from '@fnloom/sdk/server';
import { api, HttpRequest, type ApiContract } from '../shared/index.ts';
import { ApiAuthoring, apiAuthoring, editRequest, type EditedApi } from './authoring.ts';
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
  /**
   * How a checked request is sent: to the address its host was checked at (default aeye's `pinnedConnect()`, over node's
   * http and https), so a name that resolves elsewhere after the check can't move it. A seam, so tests answer without a network.
   */
  readonly connect?: PinnedConnect;
}

/**
 * The `request` kind's payload as the shared program-kind plumbing reads it: its signature and response type, its request
 * program and output program, checked by `checkApi`. One per implementation: its runs share a check cache (`ProgramKind.forRun`).
 */
const apiRequestKind = () => programKind<ApiFnSpec, ApiCheck>({
  world: (spec) => ({
    types: [spec.args, spec.returns, ...(spec.responseType === undefined ? [] : [spec.responseType])],
    programs: [spec.request, ...(spec.output === undefined ? [] : [spec.output])],
  }),
  check: (program, spec, { readable }) => checkApi(program, spec, { readable }),
});

/** Requests go to the address their host was checked at, over node's http and https. */
const DEFAULT_CONNECT: PinnedConnect = pinnedConnect();

/** What a run brings to sending: its signal, its connection, files for a file response, resource bytes. */
interface RunSending {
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
 * How a run sends to a service: the deps' connection (to the checked address) and the run's signal, files to keep a file response, resource bytes, and the run's
 * connection, but only when the run acts through this service (`connectedTo`): a connection to one service never
 * signs a request to another.
 */
function sendCtx(deps: ApiDeps, ctx: RunSending, service: ApiService, connectedTo: string | undefined): SendCtx {
  return {
    maxRedirects: ctx.config?.maxRedirects ?? deps.settings.FNLOOM_API_MAX_REDIRECTS,
    guard: new ServiceGuard(deps.lookup ?? systemLookup, service),
    connect: deps.connect ?? DEFAULT_CONNECT,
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

/** The fns a run of `make_api` calls. */
type MakeFns = FnCtx<TypesOf<ApiContract['defs']['fns']['make_api']>>['fns'];

/**
 * The api fn `make_api` was asked to change, or why it can't: only an api fn (of the `request` kind) it can see, and
 * only its owner's or an admin's, since the change is saved over it for everyone it is shared with.
 */
async function edited(name: string, fns: MakeFns, user: UserInfo): Promise<EditedApi | string> {
  // the hub reads a fn name the model wrote back at the boundary; the tools' spelling is read by the rule here too
  const fn = QualifiedName.safeParse(name.includes('/') ? name : fnOfModelNameByRule(name) ?? name);
  if (!fn.success) return `${name} is not an api fn's name: give it as your tools and search hits spell it (api/<service>.<name>).`;
  let stored;
  try {
    stored = await fns.getFn({ fn: fn.data });
  } catch (error) {
    if (error instanceof CallFailed) return `There is no fn ${fn.data} to change: ${error.message}`;
    throw error;
  }
  const spec = ApiFnSpec.safeParse(stored.payload);
  if (stored.kind !== API_KIND || !spec.success) {
    return `${stored.fn} is not an api fn (it is ${stored.kind === 'native' ? 'one of a system\'s own fns' : `a fn of the kind ${stored.kind}`}), so make_api can't change it: only api/request fns are changed this way.`;
  }
  // the hub refuses the save too (hub/fns_save with replace); asked here first, so no model call is spent on a change it can't keep
  if (stored.owner !== undefined && stored.owner !== user.id && user.role !== 'admin') return `${stored.fn} is not ${user.name}'s: only its owner or an admin may change it.`;
  return { fn: QualifiedName.parse(stored.fn), description: stored.description, spec: spec.data };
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
  const requestKind = apiRequestKind();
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
      await ctx.emit(api.events['credential.missing'], { fn, service, person, why: eventText(error.message) }, { dedupe: `${service}:${person}` });
      return;
    }
    if (error instanceof ResponseFailed) {
      const exchange = error.exchange;
      const status = exchange.response?.status ?? 0;
      const body = JSON.stringify(exchange.response?.body ?? '');
      await ctx.emit(api.events['request.failed'], { fn, service, run: ctx.run.id, method: exchange.method, host: hostOf(exchange.url), status, message: eventText(body, { max: EVENT_SHORT_TEXT_MAX }) });
      if ((status === 401 || status === 403) && due(`auth:${service}:${person}`, AUTH_FAILED_EVERY)) await ctx.emit(api.events['auth.failed'], { fn, service, person, status });
      if (status === 429 && due(`rate:${service}`, RATE_LIMITED_EVERY)) {
        const retry = Number(exchange.response?.headers.find((header) => header.key.toLowerCase() === 'retry-after')?.value);
        await ctx.emit(api.events.rate_limited, { fn, service, run: ctx.run.id, ...(Number.isFinite(retry) && retry >= 0 ? { retryAfter: retry } : {}) });
      }
      return;
    }
    if (error instanceof RequestRefused) await ctx.emit(api.events['request.refused'], { fn, service, run: ctx.run.id, why: eventText(error.message) });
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
        return service === undefined ? { reached: false, problem: `There is no service ${input.name}.` } : await checkService(service, { lookup, connect: deps.connect ?? DEFAULT_CONNECT });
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
          const editing = args.fn === undefined ? undefined : await edited(args.fn, ctx.fns, ctx.run.user);
          if (typeof editing === 'string') return ctx.fail('caller', editing);
          if (editing !== undefined && args.service !== undefined && args.service !== editing.spec.service) {
            return ctx.fail('caller', `${editing.fn} is an api fn of the ${editing.spec.service} service, not ${args.service}: give service ${editing.spec.service}, or leave it out.`);
          }
          // a change is written for its fn's service
          const serviceName = editing?.spec.service ?? args.service;
          const given = serviceName === undefined ? undefined : await services.get(serviceName);
          if (serviceName !== undefined && given === undefined) {
            return ctx.fail('caller', editing === undefined ? new NoService(serviceName).message : `${editing.fn} is for the service ${serviceName}, which is gone: ${new NoService(serviceName).message}`);
          }
          const getFn = async (fn: QualifiedName) => await ctx.fns.getFn({ fn });
          const state = new ApiAuthoring({
            host: hubProgramHost(ctx, getFn),
            service: given,
            ...(editing === undefined ? {} : { editing }),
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
              // the run's connection is the person's to the service named in `service` (`connectKey`), or, changing an api
              // fn without naming one, to that fn's service (the hub sets it as `service`): it signs requests to that one only
              send: (service) => sendCtx(deps, ctx, service, serviceName),
              async operations(service, query) {
                if (service.openapi === undefined) throw new Error(`${service.label} has no OpenAPI document set.`);
                return operationsPage(await readOperations(service.openapi, sendCtx(deps, ctx, service, undefined)), query);
              },
              getFn,
              async saveFn(save) {
                const saved = await ctx.fns.saveFn({
                  kind: API_KIND, name: save.name, description: save.description, instructions: `${editing === undefined ? 'Asked for' : 'Last changed'}: ${args.request}`, payload: save.payload,
                  examples: save.examples, tags: ['api', save.service], ...(save.replace ? { replace: true } : {}),
                });
                await ctx.emit('api_fn.saved', { fn: saved.fn, service: save.service, version: saved.version, how: 'make_api', by: ctx.run.user.id });
                return { fn: saved.fn, version: saved.version };
              },
            },
          });
          let request = args.request;
          if (editing !== undefined) {
            // the fn being changed: its programs' types bound and the fns they call loaded, so the agent edits it as it stands
            const { spec } = editing;
            await state.preload({ types: [spec.args, spec.returns, ...(spec.responseType === undefined ? [] : [spec.responseType])], programs: [spec.request, ...(spec.output === undefined ? [] : [spec.output])] });
            request = editRequest(args.request, state);
          }
          try {
            const { result } = await apiAuthoring.run(await ctx.ai(), request, state);
            ctx.log.info('api.authored', { fn: result.fn, reused: result.reused, edited: editing !== undefined, service: state.service?.name ?? null });
            return ctx.done(result);
          } catch (error) {
            if (!(error instanceof AuthoringError)) throw error;
            const why = authoringFailure(error);
            await ctx.emit('authoring.failed', { run: ctx.run.id, request: eventText(args.request, { max: EVENT_SHORT_TEXT_MAX }), why: eventText(why), ...(given === undefined ? {} : { service: given.name }) });
            if (editing !== undefined) return ctx.fail('caller', `${editing.fn} was not changed: ${why} Say more exactly what to change.`);
            return ctx.fail('caller', `No api fn was written: ${why} Say more exactly which service, which operation and what the result holds.`);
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
        check: (payload, ctx) => requestKind.problems(ApiFnSpec.parse(payload), ctx),
        async describe(payload, ctx) {
          const spec = ApiFnSpec.parse(payload);
          const lookups = kindCheckLookups(ctx);
          const { check } = await requestKind.checked(spec, lookups);
          const readable = readableApi(check, spec.service);
          const needs = requestNeeds(spec);
          // GET and HEAD read; anything else changes the service; a program that calls fns also does what they do
          const mode = strongerMode(modeOf(check.method), await calleesMode(check.calls, lookups));
          return KindDescription.parse({
            args: spec.args,
            returns: spec.returns,
            deps: requestKind.deps(check.calls),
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
          const { check, program } = await requestKind.forRun(spec, payload, ctx);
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

