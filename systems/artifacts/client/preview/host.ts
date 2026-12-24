/**
 * The Artifacts page's host for the screenshots and the templates' tests: a hub that keeps a few artifacts in memory and
 * answers the page's reads the way the web client does, runs that change them, and a URL query of its own. `ran` and
 * `went` record what the page asked for; `change` puts a new value on an artifact, as a run in the hub would.
 */
import { client } from '@ayepi/core/client';
import { ActorId, hubWebSpec, Json, jsonOf, QualifiedName, RecordId, type DataRecord, type HubWebSpec } from '@fnloom/core';
import type { ChatStart, PageHost, PageLocation, RunOutcome, SharedComponents } from '@fnloom/sdk';
import { markRaw, reactive } from 'vue';
import { z } from 'zod';

/** One artifact the hub holds. */
export interface Held {
  readonly id: string;
  readonly shared?: boolean;
  readonly value: Record<string, Json>;
}

/** When every sample artifact changed. */
const AT = Date.UTC(2026, 11, 22, 12);

function recordOf(held: Held): DataRecord {
  const { title } = held.value;
  return {
    id: RecordId.parse(held.id), type: QualifiedName.parse(held.shared === true ? 'artifacts/SharedArtifact' : 'artifacts/Artifact'), title: typeof title === 'string' ? title : '',
    version: 1, createdAt: AT, updatedAt: AT,
    value: { about: '', text: '', tags: [], errors: 0, warnings: 0, ...held.value, ...(held.shared === true ? { sharedFrom: 'rec_other', sharedBy: 'act_other' } : {}) },
  };
}

const Body = z.record(z.string(), Json);
const Query = z.object({ filters: z.array(z.object({ field: z.string(), value: Json.optional() })).default([]) });

/** A page host over these artifacts; `outcome` answers a run (nothing by default), `reads` a read fn (else what the sample hub knows). */
export function previewHost(held: readonly Held[], components: SharedComponents, outcome: (fn: string, args: Json) => RunOutcome = () => ({ ok: true, output: null }), reads: (fn: string, args: Json) => Promise<Json | undefined> = () => Promise.resolve(undefined)): {
  host: PageHost; query: Record<string, string>; went: PageLocation[]; ran: Array<{ fn: string; args: Json }>; chats: ChatStart[]; notes: string[]; change: (id: string, value: Record<string, Json>) => number;
} {
  const query = reactive<Record<string, string>>({});
  const went: PageLocation[] = [];
  const ran: Array<{ fn: string; args: Json }> = [];
  const chats: ChatStart[] = [];
  const notes: string[] = [];
  const records = held.map(recordOf);
  // as the app gives them: a page never makes a component reactive
  for (const component of Object.values(components)) { markRaw(component); }
  const answer = async (endpoint: string, body: Record<string, Json>): Promise<Json> => {
    if (endpoint === 'records') {
      const { filters } = Query.parse(body['query']);
      return jsonOf({ items: records.filter((record) => record.type === body['type'] && filters.every((filter) => {
        const { value } = record;
        return typeof value === 'object' && value !== null && !Array.isArray(value) && value[filter.field] === filter.value;
      })) });
    }
    if (endpoint === 'record') {
      const found = records.find((record) => record.id === body['id'] && record.type === body['type']);
      return found === undefined ? {} : jsonOf({ record: found });
    }
    const read = typeof body['fn'] === 'string' ? await reads(body['fn'], body['args'] ?? null) : undefined;
    if (read !== undefined) { return read; }
    if (body['fn'] === 'artifacts/render') { return { images: [{ uri: 'hub://resources/preview/sheet.png', page: 1, width: 800, height: 500 }], pages: 1 }; }
    return null;
  };
  const hub = client<HubWebSpec>({
    baseUrl: 'http://hub.test/api', manifest: hubWebSpec,
    fetchImpl: async (request) => Response.json(await answer(new URL(request.url).pathname.split('/').at(-1) ?? '', Body.parse(JSON.parse(await request.text())))),
  });
  const host: PageHost = {
    user: { id: ActorId.parse('act_ada'), kind: 'user', name: 'Ada', email: 'ada@example.test', role: 'member' },
    hub, components,
    query: {
      get values() { return query; }, get: (key: string) => query[key], set: () => undefined,
      bind: (key: string) => ({ get value() { return query[key] ?? ''; }, set value(next: string) { query[key] = next; } }),
    },
    href: () => '', go: (to) => { went.push(to); }, chatHref: (session) => `/c/${session}`, goChat: () => undefined, runHref: (run) => `/run/${run}`, goRun: () => undefined,
    eventHref: (event) => `/event/${event}`, goEvent: () => undefined, openChat: (start) => { chats.push(start); return Promise.resolve(); },
    runs: () => ({
      approvals: [], problem: '', argsOf: () => undefined, attach: () => undefined, refresh: () => undefined, close: () => undefined, approve: () => Promise.resolve(true),
      run: (fn, args) => { ran.push({ fn, args }); return Promise.resolve(outcome(fn, args)); },
    }),
    inbox: { byRun: () => undefined, load: () => Promise.resolve(), decide: () => Promise.resolve(false), problem: '' },
    notify: { ok: (title) => { notes.push(title); }, error: (title) => { notes.push(`error: ${title}`); } },
    format: { cost: (usd) => `$${String(usd)}`, relativeTime: () => 'now', fullTime: () => '' },
    live: () => undefined,
  };
  const change = (id: string, value: Record<string, Json>): number => {
    const at = records.findIndex((record) => record.id === id);
    const record = records[at];
    if (record === undefined || typeof record.value !== 'object' || record.value === null || Array.isArray(record.value)) { throw new Error(`No artifact ${id}.`); }
    const next = { ...record, version: record.version + 1, value: { ...record.value, ...value } };
    records[at] = next;
    return next.version;
  };
  return { host, query, went, ran, chats, notes, change };
}

const T = { name: 'text' };
const MONEY = { name: 'artifacts/Money' };
const optional = (type: Json): Json => ({ name: 'optional', generic: { T: type } });
const listOf = (props: Record<string, Json>): Json => ({ name: 'list', generic: { V: { name: 'obj', props } } });

/** An ordinary deck to put looks on, a template of only a look, and one with a picture slot. */
export const LOOKS: readonly Held[] = [
  {
    id: 'rec_01JDEC0000000000000000001',
    value: { kind: 'deck', title: 'Autumn plan', about: 'What we do from September.', source: '---\ntitle: Autumn plan\n---\n<!-- slide: plan -->\n# What we do from September\n\n- Open the second workshop\n- Two new classes a week\n- A fair on the last Saturday\n' },
  },
  {
    id: 'rec_01JTPL0000000000000000007',
    value: {
      kind: 'deck', title: 'House look', about: 'Our colours and fonts.', isTemplate: true,
      source: '---\ntitle: House look\ntheme: paper\naccent: "#b45309"\ntitleColor: "#7c2d12"\nfooter: Harbour Workshops\n---\n<!-- slide: title -->\n<!-- layout: title -->\n# A title\n',
      template: { uses: 'look', category: 'company' },
    },
  },
  {
    id: 'rec_01JTPL0000000000000000008',
    value: {
      kind: 'deck', title: 'Class card', about: 'One slide with a picture.', isTemplate: true,
      source: '---\ntitle: {{name}}\n---\n<!-- slide: card -->\n# {{name}}\n\n{{about}}\n\n![w:420]({{photo}})\n',
      template: {
        uses: 'both', category: 'class',
        slots: { name: 'obj', props: { name: { docs: 'The class', type: T }, about: { docs: 'What happens in it', type: { name: 'hub/LongText' } }, photo: { docs: 'A picture of it', type: { name: 'artifacts/Picture' } } } },
        preview: { name: 'Pottery for beginners', about: 'Six evenings at the wheel.', photo: 'hub://resources/hills.svg' },
      },
    },
  },
];

/** Sample templates of every kind, and one ordinary document with slots written in it. */
export const TEMPLATES: readonly Held[] = [
  {
    id: 'rec_01JTPL0000000000000000001',
    value: {
      kind: 'document', title: 'Client invoice', about: 'What we send at the end of a project.', isTemplate: true,
      source: '# Invoice for {{client.name}}\n\n{{client.city}}\n\nDue **{{date due "D MMMM YYYY"}}**\n\n| Item | Hours | Price |\n|---|--:|--:|\n{{#each items}}\n| {{name}} | {{hours}} | {{money price}} |\n{{/each}}\n\n{{#if note}}\n> {{note}}\n{{/if}}\n\nThank you for your business.\n',
      template: {
        uses: 'both', category: 'invoice', guide: 'Keep the note to two sentences and thank the client by name.',
        slots: {
          name: 'obj',
          props: {
            client: { docs: 'Who it is for', type: { name: 'obj', props: { name: { docs: 'Name', type: T }, city: { docs: 'City', type: optional(T) } } } }, due: { docs: 'When it is due', type: { name: 'date' } },
            items: { docs: 'What is billed', type: listOf({ name: { type: T }, hours: { type: { name: 'num' } }, price: { type: MONEY } }) }, note: { docs: 'A closing note', type: optional({ name: 'hub/LongText' }) },
          },
        },
        preview: { client: { name: 'Acme Ltd', city: 'Bristol' }, due: '2026-03-01', items: [{ name: 'Design', hours: 12, price: 1200 }, { name: 'Build', hours: 30, price: 3000 }], note: 'It was a pleasure working with you.' },
      },
    },
  },
  {
    id: 'rec_01JTPL0000000000000000002',
    value: {
      kind: 'deck', title: 'Project pitch', about: 'Five slides, dark.', isTemplate: true,
      source: '---\ntitle: {{project}}\ntheme: midnight\n---\n<!-- slide: title -->\n<!-- layout: title -->\n# {{project}}\n\n{{tagline}}\n\n---\n\n# Why now\n\n- One\n',
      template: { uses: 'both', category: 'pitch', slots: { name: 'obj', props: { project: { type: T }, tagline: { type: T } } }, preview: { project: 'Harbour Lights', tagline: 'A festival on the water' } },
    },
  },
  {
    id: 'rec_01JTPL0000000000000000003',
    value: { kind: 'sheet', title: 'Quote', about: 'Lines with a total and tax.', isTemplate: true, source: '{"sheets":[{"name":"Quote","cells":{"A1":"Item","B1":"Price","A2":"{{#each items}}{{name}}","B2":"{{price}}{{/each}}","A3":"Total","B3":"=SUM(B2:B2)"}}]}', template: { uses: 'both', category: 'invoice', slots: { name: 'obj', props: { items: { type: listOf({ name: { type: T }, price: { type: MONEY } }) } } } } },
  },
  {
    id: 'rec_01JTPL0000000000000000004',
    value: { kind: 'diagram', title: 'Approval flow', isTemplate: true, source: 'flowchart LR\n  A[{{who}} asks] --> B{ {{approver}} agrees? }\n  B -->|yes| C[Done]\n  B -->|no| D[Back to {{who}}]', template: { uses: 'content', category: 'process', slots: { name: 'obj', props: { who: { type: T }, approver: { type: T } } }, preview: { who: 'Team', approver: 'Lead' } } },
  },
  {
    id: 'rec_01JTPL0000000000000000005', shared: true,
    value: {
      kind: 'page', title: 'Event page', about: 'One screen with the date and a colour of your own.', isTemplate: true,
      source: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>{{name}}</title><style>body{margin:0;font-family:sans-serif;background:{{colour}};color:#fff;display:grid;place-items:center;min-height:100vh}h1{font-size:3rem}</style></head><body><main><h1>{{name}}</h1><p>{{date on "dddd D MMMM"}}</p></main></body></html>',
      template: { uses: 'both', category: 'event', slots: { name: 'obj', props: { name: { type: T }, colour: { type: T }, on: { type: { name: 'date' } } } }, preview: { name: 'Summer picnic', colour: '#0f766e', on: '2026-07-04' } },
    },
  },
  {
    id: 'rec_01JTPL0000000000000000006',
    value: { kind: 'document', title: 'Weekly report', about: 'The agent writes it from the week\'s chats.', isTemplate: true, source: '# Weekly report\n\n## What moved\n\n## What is stuck\n\n## Next week\n', template: { uses: 'both', category: 'report', guide: 'Three bullets a section. Name who is waiting on whom.' } },
  },
  {
    id: 'rec_01JDOC0000000000000000007',
    value: { kind: 'document', title: 'Welcome letter', about: 'For new members.', source: 'Dear {{name}},\n\nWelcome. Your first day is {{date start}}, with {{manager.name}}.\n\n{{#each sessions}}\n- {{title}} at {{time}}\n{{/each}}\n\n{{#if parking}}Your parking space is ready.{{/if}}\n\nThe fee is {{money fee}}.\n' },
  },
];
