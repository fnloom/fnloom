/**
 * `@fnloom/sdk/client-ui/testing`: fakes for a system page's tests (happy-dom): the hub as a real ayepi web client
 * whose answers come from the test, endpoint by endpoint (so every call is checked against the hub's own spec, and
 * what each was asked is kept); the app's shared components as plain stand-ins (the app's own are tested with the
 * app), each drawing its props as data attributes, its model as an input or a button per choice a test presses, and
 * its slots; and a page host and the app's parts over them at a URL the test sets, recording where the page went and
 * what it said. Mount a page with `global: { provide: made.provide }`.
 */
import { client } from '@ayepi/core/client';
import { ActorId, formatCost, hubWebSpec, type HubWebSpec, type UserView } from '@fnloom/core';
import { h, reactive, type FunctionalComponent } from 'vue';
import { APP_PARTS, type AppPartComponents, type AppParts, type AppPlace } from '../app-parts.ts';
import { PAGE_HOST, type HubClient, type LoadStateProps, type PageHost, type PageLocation, type SharedComponents } from '../client.ts';

/** What the fake hub answers, by endpoint name (`records`, `readFn`, `instances`): the body it was sent, read as JSON. */
export type HubAnswers = Readonly<Record<string, (body: unknown) => unknown>>;

/** The hub's web API as a real client, each endpoint answered by `answers` (one it lacks fails); what each was asked is kept. */
export function fakeHub(answers: HubAnswers): { readonly hub: HubClient; readonly calls: Readonly<Record<string, unknown[]>> } {
  const calls: Record<string, unknown[]> = {};
  const hub: HubClient = client<HubWebSpec>({
    baseUrl: 'http://hub.test/api', manifest: hubWebSpec,
    fetchImpl: async (request) => {
      const name = new URL(request.url).pathname.split('/').filter((part) => part !== '').at(-1) ?? '';
      const text = await request.text();
      const body: unknown = text === '' ? undefined : JSON.parse(text);
      (calls[name] ??= []).push(body);
      const answer = answers[name];
      try {
        if (answer === undefined) { throw new Error(`the fake hub has no ${name}`); }
        return Response.json(await answer(body));
      } catch (error) {
        return Response.json({ error: { code: 'FAILED', message: error instanceof Error ? error.message : String(error) } }, { status: 422 });
      }
    },
  });
  return { hub, calls };
}

/** The value a stand-in holds, as text for its input or select. */
function modelText(model: unknown): string | undefined {
  return typeof model === 'string' ? model : undefined;
}

/**
 * A stand-in for a shared component: a `div` naming it (`data-part`), its model as `data-value` (with an `input` that
 * edits a text model, and a button per option or tab that picks it), and its slots (a closed dialog's body and footer
 * left out).
 */
function standIn<P extends object>(name: string): FunctionalComponent<P, { 'update:modelValue': [value: unknown]; 'update:open': [open: boolean]; click: [event: MouseEvent]; confirm: [] }> {
  const part: FunctionalComponent<P, { 'update:modelValue': [value: unknown]; 'update:open': [open: boolean]; click: [event: MouseEvent]; confirm: [] }> = (props, { slots, attrs, emit }) => {
    const model: unknown = Reflect.get(props, 'modelValue') ?? Reflect.get(props, 'model-value');
    const open: unknown = Reflect.get(props, 'open');
    const choices: unknown = Reflect.get(props, 'options') ?? Reflect.get(props, 'tabs');
    const text = modelText(model);
    const picks = Array.isArray(choices) ? choices.flatMap((choice: unknown) => {
      const value: unknown = typeof choice === 'object' && choice !== null ? Reflect.get(choice, 'value') : undefined;
      return typeof value === 'string' ? [h('button', { type: 'button', 'data-pick': value, onClick: () => { emit('update:modelValue', value); } }, value)] : [];
    }) : [];
    return h('div', { ...attrs, 'data-part': name, 'data-value': model === undefined ? undefined : JSON.stringify(model), onClick: (event: MouseEvent) => { emit('click', event); } }, [
      text === undefined ? undefined : h('input', { value: text, onInput: (event: Event) => { if (event.target instanceof HTMLInputElement) { emit('update:modelValue', event.target.value); } } }),
      typeof model === 'boolean' ? h('input', { type: 'checkbox', checked: model, onChange: (event: Event) => { if (event.target instanceof HTMLInputElement) { emit('update:modelValue', event.target.checked); } } }) : undefined,
      ...picks,
      name === 'Confirm' && open !== false ? h('button', { type: 'button', 'data-action': 'confirm', onClick: () => { emit('confirm'); } }, 'Confirm') : undefined,
      slots['crumb']?.(), slots['actions']?.(), open === false ? undefined : slots['default']?.(), open === false ? undefined : slots['footer']?.(),
    ]);
  };
  part.displayName = `Fake${name}`;
  return part;
}

/** The shared components as stand-ins; `LoadState` draws its content once ready (else its empty slot or its problem). */
export function fakeComponents(): SharedComponents {
  const LoadState: FunctionalComponent<LoadStateProps> = (props, { slots, attrs }) => h('div', { ...attrs, 'data-part': 'LoadState' },
    props.loading ? 'loading' : props.problem !== '' ? props.problem : props.empty ? slots['empty']?.() ?? props.emptyTitle : props.ready ? slots['default']?.() : undefined);
  const names = [
    'Frame', 'Input', 'Markdown', 'Icon', 'Empty', 'Reasoning', 'Typing', 'ResourceViewer', 'ValueEditor', 'DataView', 'Button', 'Select', 'Textarea', 'Dialog', 'Banner', 'Badge', 'Skeleton',
    'FnPill', 'Approval', 'Conversation', 'Composer', 'Popover', 'Form', 'Events', 'Sharing',
  ] as const;
  const parts = Object.fromEntries(names.map((name) => [name, standIn(name)]));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- every name of SharedComponents is a stand-in above; a stand-in takes any props
  return { ...parts, LoadState } as unknown as SharedComponents;
}

/** The app's admin parts as stand-ins. */
export function fakeAppComponents(): AppPartComponents {
  const names = ['Tabs', 'Segmented', 'Switch', 'ChipInput', 'IconButton', 'Card', 'FnList', 'Facts', 'Confirm', 'People', 'SignInApp'] as const;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- every name of AppPartComponents is a stand-in here; a stand-in takes any props
  return Object.fromEntries(names.map((name) => [name, standIn(name)])) as unknown as AppPartComponents;
}

/** An admin, the person the fake host shows a page to unless told otherwise. */
export const FAKE_ADMIN: UserView = { id: ActorId.parse('act_ada'), kind: 'user', name: 'Ada', role: 'admin', email: 'ada@example.test' };

/** Where a fake page sits: its system, its page and the parts under it, and its query. */
export interface FakeHere {
  readonly system: string;
  readonly page: string;
  path: readonly string[];
  readonly query: Record<string, string>;
}

/** A page host over these fakes, at a place the test can change (`here`), recording where the page went and what it said. */
export function fakeHost(options: { readonly hub: HubClient; readonly system: string; readonly page: string; readonly path?: readonly string[]; readonly query?: Readonly<Record<string, string>>; readonly user?: UserView }) {
  const here: FakeHere = reactive({ system: options.system, page: options.page, path: [...(options.path ?? [])], query: { ...options.query } });
  const moves: (PageLocation | AppPlace | { readonly chat: string } | { readonly run: string } | { readonly event: string })[] = [];
  const notes: { tone: 'ok' | 'error'; title: string; detail?: string | undefined }[] = [];
  const set = (patch: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(patch)) { if (value === undefined || value === '') { Reflect.deleteProperty(here.query, key); } else { here.query[key] = value; } }
  };
  const go = (to: PageLocation): void => {
    moves.push(to);
    here.path = to.path ?? (to.page === undefined || to.page === here.page ? here.path : []);
    for (const key of Object.keys(here.query)) { Reflect.deleteProperty(here.query, key); }
    set(to.query ?? {});
  };
  const host: PageHost = {
    user: options.user ?? FAKE_ADMIN,
    hub: options.hub,
    query: {
      get values() { return { ...here.query }; },
      get: (key) => here.query[key],
      set: (patch) => { set(patch); },
      bind: (key, fallback = '') => ({ get value() { return here.query[key] ?? fallback; }, set value(next: string) { set({ [key]: next === fallback ? undefined : next }); } }),
    },
    href: (to) => `/s/${here.system}/${to.page ?? here.page}/${(to.path ?? []).join('/')}`,
    chatHref: (session) => `/chat/${session}`,
    goChat: (session) => { moves.push({ chat: session }); },
    runHref: (run) => `/run/${run}`,
    goRun: (run) => { moves.push({ run }); },
    eventHref: (event) => `/event/${event}`,
    goEvent: (event) => { moves.push({ event }); },
    go: (to) => { go(to); },
    openChat: () => Promise.resolve(),
    components: fakeComponents(),
    runs: () => { throw new Error('the fake host runs nothing'); },
    inbox: { byRun: () => undefined, load: () => Promise.resolve(), decide: () => Promise.resolve(true), problem: '' },
    notify: { ok: (title, detail) => { notes.push({ tone: 'ok', title, detail }); }, error: (title, detail) => { notes.push({ tone: 'error', title, detail }); } },
    format: { cost: formatCost, relativeTime: () => 'just now', fullTime: () => 'today' },
    live: () => undefined,
  };
  const parts: AppParts = {
    components: fakeAppComponents(),
    href: (to) => `/app/${JSON.stringify(to)}`,
    go: (to) => { moves.push(to); },
    bytes: (count) => `${count} B`,
  };
  return { host, parts, here, moves, notes, provide: { [PAGE_HOST]: host, [APP_PARTS]: parts } };
}
