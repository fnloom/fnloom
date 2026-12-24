/**
 * How many items one call of the artifacts system's bulk evals should take: the packs `systems/artifacts/server/eval/
 * pack.ts` fills. Made-up items whose right answers are known are put to real models in packs of growing size, and each
 * size's right answers, items left out, seconds and cost are printed; the constants there hold the largest size that is
 * still as right as the small ones. The steps asked are the system's own, so a change of their words is measured too.
 *
 * It calls OpenRouter with `OPENROUTER_API_KEY` and costs money (a few cents with the usual models); it stops at
 * `--most` dollars. `npx tsx scripts/eval-packs.ts [--kinds pick,write,decide,see,decide-see] [--text id] [--decide id] [--most 0.5]`
 */
import { parseArgs } from 'node:util';
import { AI } from '@aeye/ai';
import { models } from '@aeye/models';
import { OpenRouterProvider } from '@aeye/openrouter';
import type { HarnessAi } from '@fnloom/sdk/server';
import { liveEnv, liveModels } from '../packages/sdk/src/server/live.ts';
import type { EvalModel } from '../systems/artifacts/server/eval/models.ts';
import { decideStep, writtenStep } from '../systems/artifacts/server/eval/steps.ts';
import type { Asked, Item } from '../systems/artifacts/server/eval/types.ts';
import { svgToPng } from '../systems/artifacts/server/render/offload.ts';

const { values: args } = parseArgs({ options: {
  kinds: { type: 'string', default: 'pick,write,decide,see,decide-see' }, text: { type: 'string', default: liveModels()[0] ?? '' },
  decide: { type: 'string', default: 'typesafe/jev-1.14' }, most: { type: 'string', default: '0.5' }, sizes: { type: 'string' },
} });
const key = liveEnv.get('OPENROUTER_API_KEY');
if (key === undefined) { throw new Error('OPENROUTER_API_KEY is needed'); }
const most = Number(args.most);

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the steps use only `chat.get` and `decide.get`, which every aeye AI has
const ai = AI.with().providers({ openrouter: new OpenRouterProvider({ apiKey: key }) }).create({ models }) as unknown as HarnessAi;

/** A model of the installed list as the steps want it. */
function modelOf(id: string): EvalModel {
  const found = models.find((model) => model.id === id && model.provider === 'openrouter') ?? models.find((model) => id.endsWith(`/${model.id}`));
  if (found === undefined) { throw new Error(`no model ${id}`); }
  return { id, name: found.name, window: found.contextWindow, sees: found.capabilities.has('vision') };
}

/** Item content of many lengths and orders whose topic and facts are known. */
const SAYS: Readonly<Record<string, readonly string[]>> = {
  Price: ['It costs far more than the last one did.', 'Two other shops sell it for half of this.', 'I would not pay that much again.', 'Good value, honestly, cheaper than I feared.'],
  Delivery: ['It came nine days after the date I was given.', 'The courier left it in the rain next door.', 'Arrived a day early, well packed.', 'Still waiting, and tracking says nothing.'],
  Quality: ['The handle broke off in the first week.', 'Sturdy, and the finish is lovely.', 'The colour washed out straight away.', 'One leg is shorter than the others.'],
  Service: ['Nobody answered my three calls.', 'The woman on the phone sorted it in minutes.', 'I was passed between four people.', 'They were rude when I asked for help.'],
};
const FILLER = ['I bought this for my sister.', 'We have had it since spring.', 'My second order here.', 'Writing this from my phone.', 'It is the blue one.', 'I saw it in a magazine first.'];
const TOWNS = ['Leeds', 'Porto', 'Lyon', 'Graz', 'Turku', 'Bergen', 'Ghent', 'Cork', 'Split', 'Brno', 'Malmo', 'Trento'];

/** The same items every time: a small seeded generator. */
function random(seed: number): () => number {
  let state = seed;
  return () => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 2_147_483_648; };
}

interface Known { readonly item: Item; readonly topic: string; readonly code: string }

function texts(count: number): Known[] {
  const next = random(7);
  const pick = <T>(from: readonly T[]): T => { const one = from[Math.floor(next() * from.length)]; if (one === undefined) { throw new Error('empty'); } return one; };
  return Array.from({ length: count }, (_, index) => {
    const topic = pick(Object.keys(SAYS));
    const [town, order] = [pick(TOWNS), String(10_000 + Math.floor(next() * 89_999))];
    const words = [pick(FILLER), pick(SAYS[topic] ?? []), `Order ${order}, sent to ${town}.`, ...(next() < 0.3 ? [pick(FILLER)] : [])];
    return { item: { at: `row ${String(index + 2)}`, key: String(index), text: words.join(' ') }, topic, code: `${town} ${order}` };
  });
}

/** Pictures of a slide with a known chart and number on it. */
async function pictures(count: number): Promise<Known[]> {
  const next = random(11);
  const drawn: Known[] = [];
  for (let index = 0; index < count; index += 1) {
    const [topic, number] = [['Bars', 'Pie', 'Table', 'Text'][Math.floor(next() * 4)] ?? 'Text', String(100 + Math.floor(next() * 899))];
    const rows = Array.from({ length: 4 }, (_, row) => 80 + Math.floor(next() * 300) + row);
    const body = topic === 'Bars' ? rows.map((high, at) => `<rect x="${String(120 + at * 150)}" y="${String(560 - high)}" width="100" height="${String(high)}" fill="#2563eb"/>`).join('')
      : topic === 'Pie' ? '<circle cx="450" cy="380" r="180" fill="#93c5fd"/><path d="M450 380 L450 200 A180 180 0 0 1 620 440 Z" fill="#1d4ed8"/>'
        : topic === 'Table' ? rows.map((wide, at) => `<rect x="100" y="${String(200 + at * 80)}" width="800" height="80" fill="none" stroke="#333" stroke-width="3"/><line x1="500" x2="500" y1="${String(200 + at * 80)}" y2="${String(280 + at * 80)}" stroke="#333" stroke-width="3"/><text x="130" y="${String(250 + at * 80)}" font-size="32">Row ${String(wide)}</text>`).join('')
          : rows.map((_wide, at) => `<text x="120" y="${String(240 + at * 70)}" font-size="34">• A point about the plan for spring</text>`).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1120" height="630" font-family="Inter"><rect width="1120" height="630" fill="#fff"/><text x="80" y="110" font-size="56">Report ${number}</text>${body}</svg>`;
    const { bytes } = await svgToPng(svg);
    drawn.push({ item: { at: `slide ${String(index + 1)}`, key: String(index), text: '', picture: { mime: 'image/png', bytes: () => Promise.resolve(bytes) } }, topic, code: number });
  }
  return drawn;
}

const PICK: Asked = { what: 'customer comment', instructions: 'What is this comment mainly about?', fields: [{ name: 'answer', options: [{ value: 'Price' }, { value: 'Delivery' }, { value: 'Quality', means: 'the thing itself' }, { value: 'Service', means: 'the people' }] }] };
const WRITE: Asked = { what: 'customer comment', instructions: 'Write the town it was sent to and the order number, as "Leeds 12345", nothing else.', fields: [{ name: 'answer' }] };
const SEE: Asked = { what: 'picture of a slide', instructions: 'What is below the title of this slide?', fields: [{ name: 'answer', options: ['Bars', 'Pie', 'Table', 'Text'].map((value) => ({ value })) }] };
const READ: Asked = { ...SEE, instructions: 'Write the number in the slide\'s title, digits only.', fields: [{ name: 'answer' }] };

interface Kind { readonly asked: Asked; readonly sizes: readonly number[]; readonly model: string; readonly pictures: boolean; readonly right: (known: Known) => string; readonly items: number }
const KINDS: Readonly<Record<string, Kind>> = {
  pick: { asked: PICK, sizes: [10, 20, 40, 80, 160], model: args.text, pictures: false, right: (known) => known.topic, items: 320 },
  write: { asked: WRITE, sizes: [10, 20, 40, 80, 160], model: args.text, pictures: false, right: (known) => known.code, items: 320 },
  decide: { asked: PICK, sizes: [50, 100, 250, 500, 1000], model: args.decide, pictures: false, right: (known) => known.topic, items: 1000 },
  see: { asked: READ, sizes: [2, 4, 8, 16, 32], model: args.text, pictures: true, right: (known) => known.code, items: 32 },
  'decide-see': { asked: SEE, sizes: [2, 4, 8, 16, 32], model: args.decide, pictures: true, right: (known) => known.topic, items: 32 },
};

let spent = 0;
const shown = await pictures(32);
for (const name of args.kinds.split(',')) {
  const kind = KINDS[name];
  if (kind === undefined) { throw new Error(`no kind ${name}`); }
  const model = modelOf(kind.model);
  const step = kind.asked.fields.every((field) => field.options !== undefined) && kind.model === args.decide ? decideStep(ai, model, kind.asked, kind.pictures) : writtenStep(ai, model, kind.asked, kind.pictures);
  const known = kind.pictures ? shown : texts(kind.items);
  for (const size of args.sizes === undefined ? kind.sizes : args.sizes.split(',').map(Number)) {
    if (spent >= most) { console.log(`stopped: $${spent.toFixed(4)} spent`); process.exit(0); }
    const packs = Array.from({ length: Math.ceil(known.length / size) }, (_, at) => known.slice(at * size, (at + 1) * size));
    let [right, missing, cost, failed] = [0, 0, 0, ''];
    const times: number[] = [];
    // two at a time, as a hub usually lets decisions through
    const queue = [...packs];
    await Promise.all([0, 1].map(async () => {
      for (let pack = queue.shift(); pack !== undefined; pack = queue.shift()) {
        const started = performance.now();
        try {
          const got = await step.answer(pack.map((one) => one.item), AbortSignal.timeout(180_000));
          cost += got.cost;
          missing += got.unanswered.size;
          for (const one of pack) { if (String(got.answers.get(one.item)?.values['answer'] ?? '').trim() === kind.right(one)) { right += 1; } }
        } catch (error) {
          missing += pack.length;
          failed = error instanceof Error ? error.message.slice(0, 200) : String(error);
        }
        times.push(performance.now() - started);
      }
    }));
    spent += cost;
    times.sort((a, b) => a - b);
    console.log(`${name.padEnd(10)} ${String(size).padStart(4)} a call  ${(right / known.length * 100).toFixed(1).padStart(5)}% right  ${String(missing).padStart(3)} missing  ${((times[Math.floor(times.length / 2)] ?? 0) / 1000).toFixed(1).padStart(5)} s a call  $${(cost / known.length * 1000).toFixed(4)} per 1,000${failed === '' ? '' : `  ${failed}`}`);
  }
}
console.log(`spent $${spent.toFixed(4)}`);
process.exit(0);
