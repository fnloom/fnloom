/**
 * Systems' config pages on the mock hub (`MockHubOptions.configs`), for screenshots of each system's config in each
 * state: the system as the admin pages list it (its real config type), its review (its client build and config
 * component, approved), the built client the page loads it from (`/clients/<system>/<hash>/<entry>`), and what its
 * config actions answer. A script sets each system's state before a shot (`POST /api/mock-config`): its saved config
 * (none for a first run) and its config actions' answers, a result, a failure, or results by input, and how the hub
 * signs in to each provider (Settings › Sign-in apps, which a config page shows through the `SignInApp` app part).
 */
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { reject } from '@ayepi/core';
import { CONNECT_PROVIDERS, Json, PROVIDER_LABELS, SignInAppView, SystemName, type ConnectProvider, type SignInAppInput, type SystemReview, type SystemView } from '@fnloom/core';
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
  /** How the hub signs in to each provider in this state (by provider; the rest as `mockSignInApp` makes them). */
  signInApps: z.array(SignInAppView).optional(),
  /**
   * Its own config page's client build and config component: approved (the default), waiting in a pending review, or
   * switched off by an admin.
   */
  ownPage: z.enum(['approved', 'waiting', 'off']).optional(),
});
export type MockConfigState = z.infer<typeof MockConfigState>;

/** A system whose config page the mock serves. */
export interface MockConfigSystem {
  readonly view: SystemView;
  readonly review: SystemReview;
  /** Its built client entry on disk, when it draws its own config (served at the review's client URL). */
  readonly client?: string | undefined;
}

/** Where to make each provider's own app, in a few words (as the hub says it). */
const APP_WORDS: Readonly<Record<ConnectProvider, string>> = {
  google: 'In Google Cloud (console.cloud.google.com › Google Auth Platform › Clients), make a Web application client and add the redirect URL below. Turn on the APIs your systems use (Drive, Calendar).',
  microsoft: 'In Microsoft Entra (entra.microsoft.com › App registrations), register an app for the accounts you need, add a Web redirect URI (below), make a client secret, and add the Microsoft Graph delegated permissions your systems use.',
  dropbox: 'In the Dropbox App Console (dropbox.com/developers/apps), make a Scoped access app, add the redirect URI below, and tick the permissions your systems use.',
  github: 'In GitHub (Settings › Developer settings › OAuth Apps, or your organization\'s), make an OAuth App with the callback URL below. For GitHub Enterprise Server, give its address.',
  gitlab: 'In GitLab (your group or user › Applications), make a confidential application with the redirect URI below and the scopes your systems use. For a self-managed GitLab, give its address.',
  zendesk: 'In Zendesk (Admin Center › Apps and integrations › APIs › OAuth clients), add a confidential client with the redirect URL below; give its unique identifier, its secret and your Zendesk address (https://yourcompany.zendesk.com).',
};

/** A provider's sign-in setting on the mock: through fnloom.com, nobody signed in yet, unless `change` says otherwise. */
export function mockSignInApp(provider: ConnectProvider, change: Partial<SignInAppView> = {}): SignInAppView {
  return {
    provider, label: PROVIDER_LABELS[provider], use: 'fnloom', fnloom: { available: true }, redirect: 'https://hub.example.com/connect/callback',
    instructions: APP_WORDS[provider], needs: [], connections: 0, ...change,
  };
}

/** Every provider's sign-in setting, each as `mockSignInApp` makes it unless `given` has it. */
function signInAppsOf(given: readonly SignInAppView[] = []): SignInAppView[] {
  return CONNECT_PROVIDERS.map((provider) => given.find((one) => one.provider === provider) ?? mockSignInApp(provider));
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
  #signInApps: SignInAppView[] = signInAppsOf();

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

  /** How the hub signs in to each provider (Settings › Sign-in apps). */
  signInApps(): SignInAppView[] {
    return this.#signInApps;
  }

  /** Use the hub's own app for a provider (the secret is dropped: only its client id shows). */
  setSignInApp(input: SignInAppInput): SignInAppView[] {
    this.#signInApps = this.#signInApps.map((one) => (one.provider === input.provider
      ? { ...one, use: 'own' as const, own: { clientId: input.clientId, from: 'admin' as const, ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }), ...(input.tenant === undefined ? {} : { tenant: input.tenant }) } }
      : one));
    return this.#signInApps;
  }

  /** Go back to fnloom.com for a provider (or to nothing, when fnloom.com can't sign in to it). */
  clearSignInApp(provider: ConnectProvider): SignInAppView[] {
    this.#signInApps = this.#signInApps.map((one) => {
      if (one.provider !== provider) { return one; }
      const { own: _gone, ...kept } = one;
      return { ...kept, use: kept.fnloom.available ? 'fnloom' as const : 'none' as const };
    });
    return this.#signInApps;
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
      this.#signInApps = signInAppsOf(parsed.data.signInApps);
      set(parsed.data);
      res.writeHead(204);
      res.end();
    });
    return true;
  }
}
