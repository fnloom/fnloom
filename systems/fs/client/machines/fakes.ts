/**
 * Fakes for the Machines page's tests: the hub as a real ayepi web client whose HTTP answers come from the test (so
 * each call is checked against the hub's own spec), and a page host whose shared components are plain stand-ins that
 * draw their props as data attributes and their slots (the app's own components are tested with the app).
 */
import { client } from '@ayepi/core/client';
import { ActorId, hubWebSpec, Json, type HubWebSpec } from '@fnloom/core';
import type { HubClient, LoadStateProps, PageHost, SharedComponents } from '@fnloom/sdk';
import { h, reactive, type FunctionalComponent } from 'vue';
import { z } from 'zod';

/** A call's body. */
const Body = z.record(z.string(), z.unknown());

/** One call the fake hub was asked, by its endpoint's name. */
export interface HubCall {
  readonly name: string;
  readonly body: Record<string, unknown>;
}

/** An answer to a call: its JSON, or an Error to refuse it with. */
export type HubAnswer = (body: Record<string, unknown>) => unknown;

/** The hub as a real web client, its endpoints answered by `answers`; every call is kept. */
export function fakeHub(answers: Readonly<Record<string, HubAnswer>>): { hub: HubClient; calls: HubCall[] } {
  const calls: HubCall[] = [];
  const hub: HubClient = client<HubWebSpec>({
    baseUrl: 'http://hub.test/api', manifest: hubWebSpec,
    fetchImpl: async (request) => {
      const name = new URL(request.url).pathname.split('/').filter((part) => part !== '').at(-1) ?? '';
      const text = await request.text();
      const body = Body.parse(text === '' ? {} : JSON.parse(text));
      calls.push({ name, body });
      const answer = answers[name];
      if (answer === undefined) { return Response.json({ error: { code: 'FAILED', message: `no ${name} here` } }, { status: 422 }); }
      const value = answer(body);
      if (value instanceof Error) { return Response.json({ error: { code: 'READ_FAILED', message: value.message } }, { status: 400 }); }
      return Response.json(Json.parse(value));
    },
  });
  return { hub, calls };
}

/** A stand-in for a shared component: its model as `data-value`, its props as attributes, and its slots. */
function standIn<P extends object>(name: string): FunctionalComponent<P> {
  const part: FunctionalComponent<P> = (props, { slots, attrs }) => {
    const model: unknown = Reflect.get(props, 'modelValue') ?? attrs['modelValue'] ?? attrs['model-value'];
    return h('div', { ...attrs, 'data-part': name, 'data-value': model === undefined ? undefined : JSON.stringify(model) }, [slots['default']?.(), slots['actions']?.()]);
  };
  return part;
}

/** The app's components as stand-ins; `LoadState` draws what its state says. */
export function fakeComponents(): SharedComponents {
  const LoadState: FunctionalComponent<LoadStateProps> = (props, { slots }) => h('div', { 'data-part': 'LoadState' },
    props.loading ? 'loading' : props.problem !== '' ? props.problem : props.empty ? slots['empty']?.() : props.ready ? slots['default']?.() : undefined);
  return {
    Frame: standIn('Frame'), Input: standIn('Input'), Markdown: standIn('Markdown'), Icon: standIn('Icon'), Empty: standIn('Empty'), LoadState,
    Reasoning: standIn('Reasoning'), Typing: standIn('Typing'), ResourceViewer: standIn('ResourceViewer'), ValueEditor: standIn('ValueEditor'), DataView: standIn('DataView'),
    Button: standIn('Button'), Select: standIn('Select'), Textarea: standIn('Textarea'), Dialog: standIn('Dialog'), Popover: standIn('Popover'), Form: standIn('Form'), Banner: standIn('Banner'), Badge: standIn('Badge'),
    Skeleton: standIn('Skeleton'), FnPill: standIn('FnPill'), Approval: standIn('Approval'), Conversation: standIn('Conversation'), Composer: standIn('Composer'), Image: standIn('Image'), ImageMarkup: standIn('ImageMarkup'), RecordPicker: standIn('RecordPicker'), Events: standIn('Events'), Sharing: standIn('Sharing'),
  };
}

/** A page host over a fake hub, at a URL query the test can read and change, for a person of a role. */
export function fakeHost(options: { hub: HubClient; query?: Record<string, string>; role?: 'admin' | 'member' }): { host: PageHost; query: Record<string, string> } {
  const query = reactive<Record<string, string>>({ ...options.query });
  const set = (patch: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(patch)) { if (value === undefined || value === '') { Reflect.deleteProperty(query, key); } else { query[key] = value; } }
  };
  const host: PageHost = {
    user: { id: ActorId.parse('act_ada'), kind: 'user', name: 'Ada', role: options.role ?? 'member', email: 'ada@example.test', timeZone: 'UTC' },
    hub: options.hub,
    query: {
      get values() { return { ...query }; },
      get: (key) => query[key],
      set: (patch) => { set(patch); },
      bind: (key, fallback = '') => ({ get value() { return query[key] ?? fallback; }, set value(next: string) { set({ [key]: next === fallback ? undefined : next }); } }),
    },
    href: (to) => `/s/fs/${to.page ?? 'machines'}`,
    chatHref: (session) => `/c/${session}`,
    goChat: () => undefined,
    runHref: (run) => `/run/${run}`, eventHref: (event) => `/event/${event}`, goEvent: () => undefined,
    goRun: () => undefined,
    go: () => undefined,
    openChat: () => Promise.resolve(),
    components: fakeComponents(),
    runs: () => { throw new Error('the Machines page starts no runs'); },
    inbox: { byRun: () => undefined, load: () => Promise.resolve(), decide: () => Promise.resolve(false), problem: '' },
    notify: { ok: () => undefined, error: () => undefined },
    format: { cost: (usd) => `$${usd.toFixed(2)}`, relativeTime: () => 'just now', fullTime: () => 'today' },
    live: () => undefined,
  };
  return { host, query };
}
