/**
 * Exporting chats (`core/chat-transfer.ts`): one chat as Markdown, to read, or as JSON, lossless (every message with all
 * its parts, the people by name, a summary of each run its messages name and the chat's history, `history.ts`); several chats as a zip holding each as
 * Markdown and JSON, with the files their messages hold when asked (the Markdown links to them inside the zip).
 *
 * Markdown is the conversation as the chat shows it: each message under who wrote it and when (UTC), its text with
 * cites as `[n]` and the cites listed under it, the files it holds, the fns it called and what they showed, and the
 * hub's notes in italics. What the chat hides (what the hub told the model, reasoning, a form's answers) stays out of
 * it; the JSON keeps it.
 */
import JSZip from 'jszip';
import {
  CHAT_EXPORT_KIND, CHAT_EXPORT_VERSION, citeMarkersAsText, splitName,
  type ActorId, type ChatExport, type ChatExportFile, type SessionCost, type SessionId, type ChatExportFormat, type ChatExportRun, type ChatMessage, type ContentRef, type Run, type RunId, type Session,
} from '@fnloom/core';
import type { ContentStore } from '../../api/index.ts';
import type { HubStore } from '../../store/index.ts';
import { actingAsHub } from '../../store/acting.ts';
import { allRows } from '../../store/rows.ts';
import { readSpendingVisibility, sessionCost } from '../../metrics/spending.ts';
import { chatHistory, runsNamedBy } from './history.ts';
import { safeFileName, zipFilePath } from './paths.ts';

export { safeFileName, zipFilePath } from './paths.ts';

/** What exporting reads. */
export interface ChatExportDeps {
  readonly store: HubStore;
  readonly clock: () => number;
}

/** How one export is made: with each chat's cost (`costOf`), or without (the hub doesn't show this person spending). */
export interface ChatExportOptions {
  /** Who exports it (`ChatExport.exportedBy`). */
  readonly by?: ActorId | undefined;
  readonly costOf?: ((session: SessionId) => Promise<SessionCost>) | undefined;
}

/** The most bytes of files one zip holds; the rest are named in its `missing-files.txt`. */
export const ZIP_FILES_MAX = 512 * 1024 * 1024;
/** Run ids read at once. */
const RUN_BATCH = 200;

/** A chat's messages, oldest first. */
export async function chatMessages(store: HubStore, session: Session['id']): Promise<ChatMessage[]> {
  return allRows(store.table('messages'), { where: { session }, order: [['createdAt', 'asc'], ['id', 'asc']] });
}

/**
 * An export's costs for this person: each chat's, unless the hub doesn't show them spending. Worked out as the hub
 * (`actingAsHub`), as the chat's status bar works them out (`sessionCost` in `api/web/spending.ts`) once the person is
 * known to see the chat: an export made inside a person's read (`chat_export`) would otherwise read the hub's options and
 * every model call of a chat shared with them as that person, which a database keeping rows apart by person (Postgres
 * row-level security) answers with only their own chats' calls, or refuses.
 */
export async function exportCosts(store: HubStore, who: { readonly id: ActorId; readonly role: string }): Promise<ChatExportOptions> {
  const shows = who.role === 'admin' || (await actingAsHub(() => readSpendingVisibility(store))).value !== 'off';
  return shows ? { by: who.id, costOf: (session) => actingAsHub(() => sessionCost(store, session)) } : { by: who.id };
}

/** The runs a message names: its own and those its parts call, show or link to. */
export const runsNamed: (message: ChatMessage) => RunId[] = runsNamedBy;

/** A run as the JSON export keeps it. */
export function exportRun(run: Run): ChatExportRun {
  return {
    id: run.id, fn: run.fn, status: run.status, ...(run.parent === undefined ? {} : { parent: run.parent }), args: run.args,
    ...(run.outcome === undefined ? {} : { outcome: run.outcome }), cost: run.cost, totalCost: run.totalCost, createdAt: run.createdAt,
    ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
  };
}

/** A time as the Markdown shows it: `2026-12-29 14:05 UTC`. */
export function utc(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** A size in words: `512 B`, `12 KB`, `3.4 MB`. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


/** What a run's status reads as in Markdown. */
const STATUS_WORDS: Partial<Record<Run['status'], string>> = { done: 'done', failed: 'failed', cancelled: 'cancelled', running: 'still running', queued: 'waiting to run', paused: 'paused' };

/** How the Markdown links a file: its path in the zip, or nothing (only its name and size). */
export type FileLink = (ref: ContentRef, name: string) => string | undefined;

/** What rendering a chat as Markdown reads. */
export interface MarkdownInput {
  readonly session: Session;
  readonly messages: readonly ChatMessage[];
  readonly runs: ReadonlyMap<string, Pick<Run, 'fn' | 'status'>>;
  readonly names: ReadonlyMap<string, string>;
  readonly exportedAt: number;
  readonly fileLink?: FileLink;
}

/** A Markdown link's text with the characters that would end it escaped. */
function linkText(text: string): string {
  return text.replace(/[[\]\\]/g, '\\$&');
}

/** A file as a Markdown line: linked when it is in the zip. */
function fileLine(ref: ContentRef, name: string, link: FileLink | undefined): string {
  const path = link?.(ref, name);
  const label = path === undefined ? `\`${name.replace(/`/g, "'")}\`` : `[${linkText(name)}](<${path}>)`;
  return `Attached: ${label} (${sizeText(ref.size)})`;
}

/** A message's parts as Markdown: its inline words, then a list of what else it holds. */
function partsMarkdown(message: ChatMessage, input: MarkdownInput): { text: string; items: string[] } {
  let text = '';
  const items: string[] = [];
  const fn = (name: string): string => `\`${name}\``;
  for (const part of message.parts) {
    switch (part.type) {
      case 'text': text += citeMarkersAsText(part.text, message.citations ?? []); break;
      case 'mention': text += `@${part.label}`; break;
      case 'command': text += `/${splitName(part.context).local}${Object.values(part.args).map((value) => ` ${value}`).join('')}`; break;
      case 'invocation': items.push(`Ran ${fn(part.fn)}${statusOf(input, part.run)}`); break;
      case 'call': items.push(`Used ${fn(part.fn)}${statusOf(input, part.run)}`); break;
      case 'file': items.push(fileLine(part.ref, part.name, input.fileLink)); break;
      case 'attachment': items.push(`Showed: ${part.title}`); break;
      case 'link': {
        const link = part.link;
        if ('url' in link) items.push(`Link: [${linkText(link.title)}](<${link.url}>)`);
        else if ('file' in link) items.push(fileLine(link.file, link.title, input.fileLink));
        else if ('resource' in link) items.push(`Link: ${link.title ?? link.resource} (\`${link.resource}\`)`);
        else items.push(`Link: ${link.title}`);
        break;
      }
      case 'settings-change':
        for (const change of part.changes) items.push(`Changed ${change.label}: ${change.from ?? 'none'} → ${change.to ?? 'none'}`);
        break;
      // what the chat hides, and reasoning, stay out (the JSON keeps them)
      case 'reasoning': case 'kept-effects': case 'extra': case 'hook': case 'input-answer': case 'loaded-for-you': case 'systems-changed': case 'told': break;
    }
  }
  return { text: text.trim(), items };
}

/** A run's status after its fn's name, when the run is known. */
function statusOf(input: MarkdownInput, run: RunId): string {
  const status = input.runs.get(run)?.status;
  const words = status === undefined ? undefined : STATUS_WORDS[status] ?? status;
  return words === undefined ? '' : ` (${words})`;
}

/** One chat as Markdown. */
export function chatMarkdown(input: MarkdownInput): string {
  const { session, messages, names } = input;
  const lines: string[] = [`# ${session.title.replace(/\r?\n/g, ' ')}`, ''];
  const facts = [`Exported from fnloom on ${utc(input.exportedAt)}.`, `Started ${utc(session.createdAt)}.`];
  if (session.imported !== undefined) facts.push(`Imported from ${importedFrom(session.imported)}.`);
  lines.push(facts.join(' '), '');
  for (const message of messages) {
    const { text, items } = partsMarkdown(message, input);
    if (text === '' && items.length === 0) continue;
    if (message.role === 'note') {
      lines.push('---', '', ...[text, ...items].filter((line) => line !== '').map((line) => `*${line.replace(/\*/g, '\\*')}*`), '');
      continue;
    }
    lines.push('---', '', `### ${names.get(message.author) ?? (message.role === 'user' ? 'You' : 'Agent')} · ${utc(message.createdAt)}`, '');
    if (text !== '') lines.push(text, '');
    if (items.length > 0) lines.push(...items.map((item) => `- ${item}`), '');
    const cites = message.citations ?? [];
    if (cites.length > 0) {
      lines.push(...cites.map((cite) => `[${String(cite.number)}] ${cite.fn === undefined ? '' : `\`${cite.fn}\` `}${cite.path === '' ? '' : `${cite.path}: `}${cite.note}`.trim()), '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Where an imported chat came from, by name (`chatgpt:…` → ChatGPT). */
export function importedFrom(mark: string): string {
  const source = mark.slice(0, mark.indexOf(':'));
  return source === 'chatgpt' ? 'ChatGPT' : source === 'claude' ? 'Claude' : source === 'fnloom' ? 'another fnloom hub' : 'another app';
}

/** What a chat is made of: its messages, the runs they name and its people by name. */
interface Read {
  readonly messages: ChatMessage[];
  readonly runs: Map<string, Run>;
  readonly names: Map<string, string>;
}

/** Exports chats. */
export class ChatExporter {
  readonly #deps: ChatExportDeps;

  constructor(deps: ChatExportDeps) {
    this.#deps = deps;
  }

  /** The people of a chat (and anyone else who wrote in it) by name. */
  async #names(session: Session, messages: readonly ChatMessage[]): Promise<Map<string, string>> {
    const ids = new Set<ActorId>([session.owner, ...session.participants.map((p) => p.actor), ...messages.map((m) => m.author)]);
    const names = new Map<string, string>();
    for (const id of ids) {
      const actor = await this.#deps.store.table('actors').get(id);
      if (actor !== undefined) names.set(id, actor.name);
    }
    return names;
  }

  /** The runs a chat's messages name, by id. */
  async #runs(messages: readonly ChatMessage[]): Promise<Map<string, Run>> {
    const ids = [...new Set(messages.flatMap(runsNamed))];
    const out = new Map<string, Run>();
    for (let at = 0; at < ids.length; at += RUN_BATCH) {
      const page = await this.#deps.store.table('runs').find({ where: { id: { in: ids.slice(at, at + RUN_BATCH) } }, limit: RUN_BATCH });
      for (const run of page.items) out.set(run.id, run);
    }
    return out;
  }

  /** What a chat is made of, read once for every format. */
  async #read(session: Session): Promise<Read> {
    const messages = await chatMessages(this.#deps.store, session.id);
    const [runs, names] = await Promise.all([this.#runs(messages), this.#names(session, messages)]);
    return { messages, runs, names };
  }

  /** A chat's JSON export, with its history (version 2). */
  async #json(session: Session, read: Read, exportedAt: number, options: ChatExportOptions): Promise<ChatExport> {
    const history = await chatHistory({ store: this.#deps.store, costOf: options.costOf }, session, read.messages);
    return {
      kind: CHAT_EXPORT_KIND, version: CHAT_EXPORT_VERSION, exportedAt, ...(options.by === undefined ? {} : { exportedBy: options.by }),
      chat: {
        id: session.id, title: session.title, agent: session.agent, ...(session.model === undefined ? {} : { model: session.model }), owner: session.owner,
        ...(session.folder === undefined ? {} : { folder: session.folder }), archived: session.archived, ...(session.imported === undefined ? {} : { imported: session.imported }),
        createdAt: session.createdAt, updatedAt: session.updatedAt,
      },
      people: session.participants.map((p) => ({ actor: p.actor, name: read.names.get(p.actor) ?? p.actor, role: p.role })),
      messages: read.messages,
      runs: [...read.runs.values()].sort((a, b) => a.createdAt - b.createdAt).map(exportRun),
      history,
    };
  }

  /** One chat as Markdown or JSON. */
  async one(session: Session, format: ChatExportFormat, options: ChatExportOptions = {}): Promise<ChatExportFile> {
    const read = await this.#read(session);
    const exportedAt = this.#deps.clock();
    const base = safeFileName(session.title);
    if (format === 'json') {
      return { name: `${base}.json`, mime: 'application/json', text: `${JSON.stringify(await this.#json(session, read, exportedAt, options), null, 2)}\n`, messages: read.messages.length };
    }
    return { name: `${base}.md`, mime: 'text/markdown', text: chatMarkdown({ session, ...read, exportedAt }), messages: read.messages.length };
  }

  /**
   * Chats as a zip: each as `<date> <title>.md` and `.json` at its root (a name used twice gets the chat's id), and with
   * `files`, each file their messages hold under `files/`, which the Markdown links to. Files whose bytes are gone, or
   * past `ZIP_FILES_MAX` in all, are named in `missing-files.txt` instead.
   */
  async zip(sessions: readonly Session[], options: ChatExportOptions & { readonly files: boolean; readonly content: Pick<ContentStore, 'has' | 'read'> }): Promise<{ bytes: Uint8Array; missingFiles: number }> {
    const zip = new JSZip();
    const exportedAt = this.#deps.clock();
    const used = new Set<string>();
    const added = new Set<string>();
    const missing: string[] = [];
    let bytes = 0;
    for (const session of sessions) {
      const read = await this.#read(session);
      let base = `${new Date(session.createdAt).toISOString().slice(0, 10)} ${safeFileName(session.title)}`;
      if (used.has(base.toLowerCase())) base = `${base} ${session.id}`;
      used.add(base.toLowerCase());
      const wanted: Array<{ ref: ContentRef; name: string }> = [];
      const fileLink: FileLink | undefined = options.files ? (ref, name) => { wanted.push({ ref, name }); return zipFilePath(ref, name); } : undefined;
      zip.file(`${base}.md`, chatMarkdown({ session, ...read, exportedAt, ...(fileLink === undefined ? {} : { fileLink }) }));
      const json = await this.#json(session, read, exportedAt, options);
      zip.file(`${base}.json`, `${JSON.stringify(json, null, 2)}\n`);
      // and every other file the history holds (a fn's pictures, a subagent's files), so an import shows them too
      if (options.files) wanted.push(...(json.history?.files ?? []));
      for (const { ref, name } of wanted) {
        const path = zipFilePath(ref, name);
        if (added.has(path)) continue;
        added.add(path);
        if (bytes + ref.size > ZIP_FILES_MAX) { missing.push(`${path}: past the ${sizeText(ZIP_FILES_MAX)} this zip holds of files`); continue; }
        if (!(await options.content.has(ref))) { missing.push(`${path}: no longer on the hub`); continue; }
        zip.file(path, await options.content.read(ref, 0, ref.size));
        bytes += ref.size;
      }
    }
    if (missing.length > 0) zip.file('missing-files.txt', `${missing.join('\n')}\n`);
    return { bytes: await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } }), missingFiles: missing.length };
  }
}
