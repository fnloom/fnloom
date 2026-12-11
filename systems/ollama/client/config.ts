/**
 * The Ollama config page's logic (`OllamaConfig.vue`): the config it starts from, the server setting as one flat
 * draft (whatever its mode) and back, switching modes, offering a model, the problems people must fix before saving
 * (in their words, by field path), and what each check found, in words.
 */
import type { CheckOutcome, ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import {
  OLLAMA_SYSTEM_PORT, OllamaModelName, taggedModel, type InstalledModel, type ModelTest, type OllamaConfigInput, type ServerCheck,
} from '../shared/index.ts';
import { bytes } from './logic.ts';

/** The server setting as the config holds it (before its defaults are filled in). */
export type ServerInput = NonNullable<OllamaConfigInput['server']>;
/** One offer as the config holds it. */
export type OfferInput = NonNullable<OllamaConfigInput['offered']>[number];
/** The three ways this instance gets Ollama. */
export type ServerMode = ServerInput['mode'];

/** Every field of any mode's server setting, flat, so the page reads them without narrowing. */
export interface ServerFields {
  readonly mode: ServerMode;
  readonly version?: string | undefined;
  readonly path?: string | undefined;
  readonly modelsDir?: string | undefined;
  readonly url?: string | undefined;
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly autoStart?: boolean | undefined;
  readonly contextLength?: number | undefined;
  readonly keepAlive?: string | undefined;
}

/** The config a first run starts from: Ollama installed in this instance's own folder, nothing offered yet. */
export const EMPTY_CONFIG: OllamaConfigInput = { server: { mode: 'managed' }, offered: [] };

/** The server setting a config has (the default one when it names none). */
export function serverOf(config: OllamaConfigInput): ServerFields {
  return config.server ?? { mode: 'managed' };
}

/** The offers a config has. */
export function offersOf(config: OllamaConfigInput): readonly OfferInput[] {
  return config.offered ?? [];
}

/** Drop the fields left blank, so the server's defaults apply. */
function defined<T extends object>(value: T): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same object with its undefined fields left out
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

/** A flat server setting as the config holds it: only its mode's fields. */
export function serverInput(fields: ServerFields): ServerInput {
  const runs = { port: fields.port, host: fields.host, autoStart: fields.autoStart, contextLength: fields.contextLength, keepAlive: fields.keepAlive };
  switch (fields.mode) {
    case 'managed': return defined({ mode: 'managed' as const, version: fields.version, ...runs });
    case 'binary': return defined({ mode: 'binary' as const, path: fields.path, modelsDir: fields.modelsDir, ...runs });
    case 'url': return { mode: 'url', url: fields.url ?? '' };
  }
}

/** The server setting switched to another mode, keeping what carries over (the port, the address it listens on). */
export function withMode(fields: ServerFields, mode: ServerMode): ServerInput {
  return serverInput({ ...fields, mode, ...(mode === 'url' && fields.url === undefined ? { url: '' } : {}) });
}

/** How this instance can get Ollama, in words. */
export const MODE_OPTIONS: readonly ConfigOption[] = [
  { value: 'managed', label: 'Install it for me', about: 'fnloom downloads the official Ollama into its own folder on this machine and runs it. Nothing is installed system-wide. The easiest start.' },
  { value: 'binary', label: 'Use the Ollama on this machine', about: 'Ollama is installed already (from ollama.com); fnloom runs that program, with its own models folder.' },
  { value: 'url', label: 'Use an Ollama running elsewhere', about: 'Another machine or service runs Ollama; fnloom uses its models but never starts or stops it.' },
];

/** Who may reach a server this instance runs. */
export const HOST_OPTIONS: readonly ConfigOption[] = [
  { value: '127.0.0.1', label: 'Only this machine', about: 'The safe choice: nothing else on the network can use it.' },
  { value: '0.0.0.0', label: 'Other machines too', about: 'Anything on your network can reach it at this machine’s address. Ollama has no password of its own.' },
];

/** A new offer: no model yet. */
export function newOffer(): OfferInput {
  return { model: '' };
}

/** The offers with a model the server has added (once), as Ollama names it with its tag. */
export function withOffer(offers: readonly OfferInput[], model: string): OfferInput[] {
  const tagged = taggedModel(model);
  return offers.some((offer) => offer.model !== '' && taggedModel(offer.model) === tagged) ? [...offers] : [...offers.filter((offer) => offer.model !== ''), { model: tagged }];
}

/** Whether a model is offered. */
export function isOffered(offers: readonly OfferInput[], model: string): boolean {
  const tagged = taggedModel(model);
  return offers.some((offer) => offer.model !== '' && taggedModel(offer.model) === tagged);
}

/** An offer with only the fields set (blank ones dropped, `decision` only when on). */
export function cleanOffer(offer: OfferInput): OfferInput {
  const prefixes = offer.prefixes === undefined ? undefined : defined({ document: blankless(offer.prefixes.document), query: blankless(offer.prefixes.query) });
  return defined({
    model: offer.model, label: blankless(offer.label), contextWindow: offer.contextWindow, maxOutput: offer.maxOutput,
    decision: offer.decision === true ? true : undefined, prefixes: prefixes === undefined || Object.keys(prefixes).length === 0 ? undefined : prefixes,
  });
}

/** Text, or undefined when blank. */
function blankless(text: string | undefined): string | undefined {
  return text === undefined || text.trim() === '' ? undefined : text;
}

const VERSION = /^(?:latest|v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)$/u;
const HOST = /^[A-Za-z0-9.:[\]-]+$/u;
const KEEP_ALIVE = /^-?\d+(?:\.\d+)?[smh]?$/u;
const SERVER_URL = /^https?:\/\/[^\s/]+\/?$/u;

/**
 * The problems to fix before saving, by field path: the mode's fields (a full address with no path, a version, a
 * port above 1023, an address to listen on, how long a model stays loaded), and each offer's model named as Ollama
 * names one, offered once.
 */
export function ollamaProblems(config: OllamaConfigInput): ConfigProblems {
  const out: Record<string, string[]> = {};
  const add = (path: string, line: string): void => { (out[path] ??= []).push(line); };
  const server = serverOf(config);
  if (server.mode === 'url') {
    const url = (server.url ?? '').trim();
    if (url === '') { add('server.url', 'Type the address Ollama answers on (http://192.168.1.20:11434).'); }
    else if (!/^https?:\/\//u.test(url)) { add('server.url', 'An address starts with http:// or https://.'); }
    else if (!SERVER_URL.test(url)) { add('server.url', 'Only the machine and port: no path after it (http://gpu-box:11434, not …/api).'); }
  } else {
    if (server.mode === 'managed' && server.version !== undefined && !VERSION.test(server.version.trim())) { add('server.version', 'Type “latest”, or a version such as 0.12.3.'); }
    if (server.port !== undefined && (!Number.isInteger(server.port) || server.port < 1_024 || server.port > 65_535)) { add('server.port', 'A port from 1024 to 65535.'); }
    if (server.host !== undefined && !HOST.test(server.host)) { add('server.host', 'An address such as 127.0.0.1 or 0.0.0.0.'); }
    if (server.keepAlive !== undefined && !KEEP_ALIVE.test(server.keepAlive)) { add('server.keepAlive', 'A time such as 5m, 30s or 1h; -1 keeps it loaded always.'); }
    if (server.contextLength !== undefined && (server.contextLength < 256 || server.contextLength > 1_048_576)) { add('server.contextLength', 'From 256 to 1,048,576 tokens.'); }
  }
  const seen = new Set<string>();
  offersOf(config).forEach((offer, at) => {
    const name = offer.model.trim();
    const path = `offered.${String(at)}.model`;
    if (name === '') { add(path, 'Name the model, as Ollama does (qwen3:8b).'); return; }
    if (!OllamaModelName.safeParse(name).success) { add(path, 'A model name such as qwen3:8b or hf.co/org/repo:Q4_K_M.'); return; }
    const tagged = taggedModel(name);
    if (seen.has(tagged)) { add(path, `${tagged} is offered already.`); }
    seen.add(tagged);
    if (offer.contextWindow !== undefined && (offer.contextWindow < 256 || offer.contextWindow > 1_048_576)) { add(`offered.${String(at)}.contextWindow`, 'From 256 to 1,048,576 tokens.'); }
  });
  return out;
}

/** What checking the server found, for its Check row. */
export function serverOutcome(found: ServerCheck): CheckOutcome {
  if (found.answering) {
    const count = found.models.length;
    return {
      ok: true, status: 'connected',
      title: `Ollama ${found.version ?? ''} answers, with ${count === 0 ? 'no models yet' : `${String(count)} ${count === 1 ? 'model' : 'models'}`}`.replace('  ', ' '),
      detail: [`at ${found.url}`, found.binary === undefined ? '' : `running ${found.binary}`].filter((part) => part !== '').join(' · '),
    };
  }
  // installed or found, just not running: nothing is wrong yet
  const ready = found.installed !== undefined || found.binary !== undefined;
  return { ok: ready, status: ready ? 'off' : 'error', title: ready ? 'Ready, not running yet' : `Not running at ${found.url}`, detail: found.problem };
}

/** A model as one line: its size, parameters and abilities (`5.2 GB · 8.2B · tools`). */
export function modelLine(model: InstalledModel): string {
  const shown = model.capabilities.filter((ability) => ability !== 'chat' && ability !== 'streaming' && ability !== 'json');
  return [bytes(model.size), model.parameters ?? '', ...shown].filter((part) => part !== '').join(' · ');
}

/** What trying a model found, for its Test row. */
export function testOutcome(found: ModelTest): CheckOutcome {
  const took = found.ms >= 1_000 ? `${(found.ms / 1_000).toFixed(1)} s` : `${String(found.ms)} ms`;
  if (!found.ok) { return { ok: false, title: 'It didn’t answer', detail: found.problem }; }
  return found.kind === 'embedding'
    ? { ok: true, title: `Works: ${String(found.dimensions ?? 0)} numbers per text`, detail: `An embedding model, for search. Took ${took} (loading it included).` }
    : { ok: true, title: `Works: it said “${found.reply ?? ''}”`, detail: `Took ${took} (loading it included; later answers are faster).` };
}

/** The port a server this instance runs listens on when the config names none. */
export const DEFAULT_PORT = OLLAMA_SYSTEM_PORT;
