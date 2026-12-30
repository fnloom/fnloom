/**
 * Reading another app's chat export (`core/chat-transfer.ts`): the bytes the person uploaded (an export zip, or the
 * JSON in one) into conversations the importer makes chats of. Three shapes are known:
 *
 * - **ChatGPT** (Settings › Data controls › Export): `conversations.json`, an array of conversations, each a tree of
 *   messages (`mapping`) whose branch shown last ends at `current_node`. That branch is read from its end back to its
 *   root; tool calls, tool output, hidden and system messages are left out, and the model's thoughts become reasoning.
 * - **Claude** (Settings › Privacy › Export data): `conversations.json`, an array of conversations, each with its
 *   `chat_messages` in order (`human` and `assistant`), their text, thinking and attached files.
 * - **fnloom**: a chat's JSON export (`ChatExport`), or an array of them.
 *
 * Each conversation is read on its own: one that can't be read becomes a problem, the rest are still imported. The
 * formats are read loosely (a field that is missing or of another type is skipped), as both apps change their exports
 * without notice. Characters from Unicode's private-use area are taken out of all text: ChatGPT marks its citations
 * with them, and the hub's own cite markers are private-use characters.
 */
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { CHAT_EXPORT_KIND, CHAT_EXPORT_VERSION, CITE_MARKER, ChatExport, citeMarkersAsText, type ChatExportHistory, type ChatImportSource } from '@fnloom/core';

/** The largest export text read (a JSON string can't be much longer). */
export const IMPORT_TEXT_MAX = 256 * 1024 * 1024;
/** The most characters of an attached file's text kept in a message (Claude keeps the text of what was attached). */
export const ATTACHMENT_TEXT_MAX = 20_000;
/** The longest title kept. */
export const TITLE_MAX = 200;

/** A message of an imported conversation. */
export interface ImportedMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  /** The model's reasoning before its answer, when the export keeps it. */
  readonly reasoning?: string;
  /** The names of files attached to it (their bytes aren't in the export). */
  readonly files?: readonly string[];
  /** When it was written (ms since 1970), when the export says. */
  readonly at?: number;
}

/** One imported conversation. */
export interface ImportedChat {
  /** Its id in the app it came from (or one made from its content when it has none). */
  readonly id: string;
  readonly title: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly messages: readonly ImportedMessage[];
  /** A fnloom chat exported with its history (version 2): imported as the same chat (`restore.ts`), not only its words. */
  readonly exported?: ChatExport & { readonly history: ChatExportHistory };
}

/** A file in an export zip by its path there, or undefined when the zip has none there (or the export isn't a zip). */
export type ExportFile = (path: string) => Promise<Uint8Array | undefined>;

/** What an export held. */
export interface ParsedExport {
  readonly source: ChatImportSource;
  /** How many conversations it held, read or not. */
  readonly found: number;
  readonly chats: readonly ImportedChat[];
  /** Why the conversations that couldn't be read couldn't be. */
  readonly problems: readonly string[];
  /** The files beside the conversations in an export zip (a fnloom zip's `files/`). */
  readonly file: ExportFile;
}

/** An export that can't be imported at all, with why in words the person reads. */
export class ImportRefused extends Error {
  override readonly name = 'ImportRefused';
}

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A plain object, or undefined. */
function obj(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** A string, or undefined. */
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A finite number, or undefined. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** An array, or an empty one. */
function arr(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Seconds since 1970 (ChatGPT's times) as ms. */
function seconds(value: unknown): number | undefined {
  const n = num(value);
  return n === undefined || n <= 0 ? undefined : Math.round(n * 1000);
}

/** An ISO time (Claude's) as ms. */
function iso(value: unknown): number | undefined {
  const text = str(value);
  if (text === undefined) return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : at;
}

/**
 * Text with Unicode's private-use characters taken out: ChatGPT's citation spans (`\ue200…\ue201`) go whole, any other
 * such character alone, and a hub cite marker whole. Line ends become `\n`.
 */
export function cleanText(text: string): string {
  return text.replace(/\ue200[^\ue201]*\ue201/g, '').replace(CITE_MARKER, '').replace(/[\ue000-\uf8ff]/g, '').replace(/\r\n?/g, '\n');
}

/** An id made from a conversation's content, for one whose export has none. */
function contentId(...parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/** A title, one line, or the start of the first message the person wrote, or a plain one. */
export function titleOf(given: string | undefined, messages: readonly ImportedMessage[]): string {
  const line = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const own = line(given ?? '');
  if (own !== '') return own.slice(0, TITLE_MAX);
  const first = messages.find((m) => m.role === 'user' && line(m.text) !== '');
  if (first === undefined) return 'Imported chat';
  const text = line(first.text);
  return text.length <= 60 ? text : `${text.slice(0, 59).trimEnd()}…`;
}

/**
 * Messages with each run of messages from one side joined into one (ChatGPT writes an answer as several messages:
 * its thoughts, then its text), and those with nothing to say left out.
 */
export function joinRuns(messages: readonly ImportedMessage[]): ImportedMessage[] {
  const out: ImportedMessage[] = [];
  const join = (a: string | undefined, b: string | undefined): string | undefined => [a, b].filter((t): t is string => t !== undefined && t.trim() !== '').join('\n\n') || undefined;
  for (const message of messages) {
    const prev = out.at(-1);
    if (prev !== undefined && prev.role === message.role) {
      const files = [...(prev.files ?? []), ...(message.files ?? [])];
      const reasoning = join(prev.reasoning, message.reasoning);
      out[out.length - 1] = {
        role: prev.role, text: join(prev.text, message.text) ?? '', ...(reasoning === undefined ? {} : { reasoning }), ...(files.length === 0 ? {} : { files }),
        ...(prev.at === undefined ? (message.at === undefined ? {} : { at: message.at }) : { at: prev.at }),
      };
    } else out.push(message);
  }
  return out.filter((m) => m.text.trim() !== '' || (m.files?.length ?? 0) > 0);
}

// ── ChatGPT ──────────────────────────────────────────────────────────────────

/** The text and files of a ChatGPT message's content, and its thoughts. */
function chatgptContent(content: Record<string, unknown>): { text: string; files: string[]; reasoning?: string } | undefined {
  const type = str(content['content_type']);
  const files: string[] = [];
  if (type === 'text') return { text: arr(content['parts']).map((p) => str(p) ?? '').join('\n'), files };
  if (type === 'multimodal_text') {
    const texts: string[] = [];
    for (const part of arr(content['parts'])) {
      const text = str(part);
      if (text !== undefined) { texts.push(text); continue; }
      const piece = obj(part);
      if (piece === undefined) continue;
      const kind = str(piece['content_type']);
      if (kind === 'image_asset_pointer') files.push('image');
      else if (kind === 'audio_transcription' && str(piece['text']) !== undefined) texts.push(str(piece['text']) ?? '');
    }
    return { text: texts.join('\n'), files };
  }
  if (type === 'code') {
    const text = str(content['text']) ?? '';
    return { text: text.trim() === '' ? '' : `\`\`\`${str(content['language']) === 'unknown' ? '' : str(content['language']) ?? ''}\n${text}\n\`\`\``, files };
  }
  if (type === 'thoughts') {
    const reasoning = arr(content['thoughts']).map((t) => { const thought = obj(t); return [str(thought?.['summary']), str(thought?.['content'])].filter((s) => s !== undefined && s !== '').join('\n'); }).filter((s) => s !== '').join('\n\n');
    return { text: '', files, ...(reasoning === '' ? {} : { reasoning }) };
  }
  // tool output, browsing, quotes, recaps, errors: not part of the conversation as it read
  return undefined;
}

/** One ChatGPT message as an imported message, or undefined for one that wasn't part of the conversation as it read. */
function chatgptMessage(message: Record<string, unknown>): ImportedMessage | undefined {
  const role = str(obj(message['author'])?.['role']);
  if (role !== 'user' && role !== 'assistant') return undefined;
  const metadata = obj(message['metadata']);
  if (metadata?.['is_visually_hidden_from_conversation'] === true) return undefined;
  // an assistant message to a tool (code, search, a plugin) is a call, not an answer
  const recipient = str(message['recipient']);
  if (role === 'assistant' && recipient !== undefined && recipient !== 'all') return undefined;
  const content = obj(message['content']);
  const read = content === undefined ? undefined : chatgptContent(content);
  if (read === undefined) return undefined;
  const attached = arr(metadata?.['attachments']).map((a) => str(obj(a)?.['name'])).filter((n): n is string => n !== undefined && n !== '');
  const files = [...read.files.filter((f) => f !== 'image' || attached.length === 0), ...attached];
  const at = seconds(message['create_time']);
  return {
    role, text: cleanText(read.text), ...(read.reasoning === undefined ? {} : { reasoning: cleanText(read.reasoning) }), ...(files.length === 0 ? {} : { files }), ...(at === undefined ? {} : { at }),
  };
}

/** The branch of a ChatGPT conversation shown last: from its `current_node` (or its newest leaf) back to the root. */
function chatgptBranch(mapping: Record<string, unknown>, current: string | undefined): Record<string, unknown>[] {
  let at = current !== undefined && obj(mapping[current]) !== undefined ? current : undefined;
  if (at === undefined) {
    // no current node: the leaf written last
    let newest = -1;
    for (const [id, value] of Object.entries(mapping)) {
      const node = obj(value);
      if (node === undefined || arr(node['children']).length > 0) continue;
      const time = num(obj(node['message'])?.['create_time']) ?? 0;
      if (time > newest) { newest = time; at = id; }
    }
  }
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  while (at !== undefined && !seen.has(at)) {
    seen.add(at);
    const node = obj(mapping[at]);
    if (node === undefined) break;
    const message = obj(node['message']);
    if (message !== undefined) out.push(message);
    at = str(node['parent']);
  }
  return out.reverse();
}

/** One ChatGPT conversation. */
export function chatgptChat(value: unknown): ImportedChat {
  const conversation = obj(value);
  const mapping = obj(conversation?.['mapping']);
  if (conversation === undefined || mapping === undefined) throw new Error('it has no messages (`mapping`)');
  const messages = joinRuns(chatgptBranch(mapping, str(conversation['current_node'])).map(chatgptMessage).filter((m) => m !== undefined));
  const createdAt = seconds(conversation['create_time']);
  const updatedAt = seconds(conversation['update_time']);
  const id = str(conversation['conversation_id']) ?? str(conversation['id']) ?? contentId(conversation['title'], conversation['create_time'], messages.slice(0, 2));
  return { id, title: titleOf(str(conversation['title']), messages), ...(createdAt === undefined ? {} : { createdAt }), ...(updatedAt === undefined ? {} : { updatedAt }), messages };
}

// ── Claude ───────────────────────────────────────────────────────────────────

/** An attached file's text as it goes into the message (cut past `ATTACHMENT_TEXT_MAX`). */
function attachmentText(name: string, text: string): string {
  const cut = text.length > ATTACHMENT_TEXT_MAX;
  const body = cut ? text.slice(0, ATTACHMENT_TEXT_MAX) : text;
  return `Attached file: ${name}\n\n\`\`\`\n${body.replace(/```/g, '`\u200b``')}\n\`\`\`${cut ? `\n\n(Only the first ${String(ATTACHMENT_TEXT_MAX)} characters of ${name} were imported.)` : ''}`;
}

/** One Claude message. */
function claudeMessage(value: unknown): ImportedMessage | undefined {
  const message = obj(value);
  const sender = str(message?.['sender']);
  if (message === undefined || (sender !== 'human' && sender !== 'assistant')) return undefined;
  const blocks = arr(message['content']).map(obj).filter((b) => b !== undefined);
  const texts = blocks.filter((b) => b['type'] === 'text').map((b) => str(b['text']) ?? '');
  const thinking = blocks.filter((b) => b['type'] === 'thinking').map((b) => str(b['thinking']) ?? '').filter((t) => t !== '');
  let text = texts.length > 0 ? texts.join('\n\n') : str(message['text']) ?? '';
  const files: string[] = [];
  for (const attachment of arr(message['attachments']).map(obj)) {
    const name = str(attachment?.['file_name']) ?? 'file';
    const extracted = str(attachment?.['extracted_content']);
    if (extracted !== undefined && extracted.trim() !== '') text = `${text}\n\n${attachmentText(name, extracted)}`;
    else files.push(name);
  }
  for (const file of arr(message['files']).map(obj)) {
    const name = str(file?.['file_name']);
    if (name !== undefined && name !== '') files.push(name);
  }
  const at = iso(message['created_at']);
  return {
    role: sender === 'human' ? 'user' : 'assistant', text: cleanText(text),
    ...(thinking.length === 0 ? {} : { reasoning: cleanText(thinking.join('\n\n')) }), ...(files.length === 0 ? {} : { files: [...new Set(files)] }), ...(at === undefined ? {} : { at }),
  };
}

/** One Claude conversation. */
export function claudeChat(value: unknown): ImportedChat {
  const conversation = obj(value);
  if (conversation === undefined || !Array.isArray(conversation['chat_messages'])) throw new Error('it has no messages (`chat_messages`)');
  const messages = joinRuns(arr(conversation['chat_messages']).map(claudeMessage).filter((m) => m !== undefined));
  const createdAt = iso(conversation['created_at']);
  const updatedAt = iso(conversation['updated_at']);
  const id = str(conversation['uuid']) ?? contentId(conversation['name'], conversation['created_at'], messages.slice(0, 2));
  return { id, title: titleOf(str(conversation['name']), messages), ...(createdAt === undefined ? {} : { createdAt }), ...(updatedAt === undefined ? {} : { updatedAt }), messages };
}

// ── fnloom ───────────────────────────────────────────────────────────────────

/** What a fnloom export newer than this hub reads is told. */
export function newerExport(version: number): string {
  return `This chat was exported by a newer fnloom (export format ${String(version)}); this hub reads up to format ${String(CHAT_EXPORT_VERSION)}. Update the hub, then import it again.`;
}

/** A fnloom chat export with its history, read whole (every row checked against this hub's shapes), or why not. */
function fullExport(value: unknown): ChatExport & { readonly history: ChatExportHistory } {
  const parsed = ChatExport.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`its history can't be read (${issue === undefined ? 'not a chat export' : `${issue.path.join('.')}: ${issue.message}`})`);
  }
  const { history } = parsed.data;
  if (history === undefined) throw new Error('it has no history');
  return { ...parsed.data, history };
}

/**
 * One fnloom chat export: its people's and agent's messages, with their text (cites as `[n]`), reasoning and files, and
 * with its history (version 2) the whole export to restore. An export newer than this hub reads is refused.
 */
export function fnloomChat(value: unknown): ImportedChat {
  const exported = obj(value);
  const chat = obj(exported?.['chat']);
  if (exported === undefined || chat === undefined || !Array.isArray(exported['messages'])) throw new Error('it isn\'t a fnloom chat export');
  const version = num(exported['version']) ?? 1;
  if (version > CHAT_EXPORT_VERSION) throw new ImportRefused(newerExport(version));
  const full = version >= 2 && exported['history'] !== undefined ? fullExport(value) : undefined;
  const messages: ImportedMessage[] = [];
  for (const raw of arr(exported['messages'])) {
    const message = obj(raw);
    const role = str(message?.['role']);
    if (message === undefined || (role !== 'user' && role !== 'assistant')) continue;
    const citations = arr(message['citations']).map(obj).flatMap((c) => (num(c?.['index']) !== undefined && num(c?.['number']) !== undefined ? [{ index: num(c?.['index']) ?? 0, number: num(c?.['number']) ?? 0 }] : []));
    let text = '';
    const reasoning: string[] = [];
    const files: string[] = [];
    for (const part of arr(message['parts']).map(obj)) {
      const type = str(part?.['type']);
      if (type === 'text') text += citeMarkersAsText(str(part?.['text']) ?? '', citations);
      else if (type === 'mention') text += `@${str(part?.['label']) ?? ''}`;
      else if (type === 'reasoning') reasoning.push(str(part?.['text']) ?? '');
      else if (type === 'file') files.push(str(part?.['name']) ?? 'file');
    }
    const at = num(message['createdAt']);
    const thought = reasoning.filter((r) => r.trim() !== '').join('\n\n');
    messages.push({ role, text: cleanText(text), ...(thought === '' ? {} : { reasoning: cleanText(thought) }), ...(files.length === 0 ? {} : { files }), ...(at === undefined ? {} : { at }) });
  }
  const joined = joinRuns(messages);
  const createdAt = num(chat['createdAt']);
  const updatedAt = num(chat['updatedAt']);
  return {
    id: str(chat['id']) ?? contentId(chat['title'], joined.slice(0, 2)), title: full?.chat.title ?? titleOf(str(chat['title']), joined),
    ...(createdAt === undefined ? {} : { createdAt }), ...(updatedAt === undefined ? {} : { updatedAt }), messages: joined, ...(full === undefined ? {} : { exported: full }),
  };
}

// ── reading the file ─────────────────────────────────────────────────────────

/** Which app an export's conversations came from, by their shape. */
export function sourceOf(conversations: readonly unknown[]): ChatImportSource | undefined {
  const first = conversations.map(obj).find((c) => c !== undefined);
  if (first === undefined) return undefined;
  if (first['kind'] === CHAT_EXPORT_KIND) return 'fnloom';
  if (obj(first['mapping']) !== undefined) return 'chatgpt';
  if (Array.isArray(first['chat_messages'])) return 'claude';
  return undefined;
}

/** The conversations of an export's parsed JSON: an array of them, or one. */
function conversationsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const one = obj(value);
  return one === undefined ? [] : [one];
}

/** What a file that isn't an export is told. */
const NOT_AN_EXPORT = 'This file isn\'t a chat export fnloom knows: upload the zip ChatGPT or Claude emailed you (or the conversations.json in it), or a fnloom chat\'s JSON export.';

/** Parse an export's JSON text, refusing what can't be read. */
function parseJson(text: string, name: string): unknown {
  if (text.length > IMPORT_TEXT_MAX) throw new ImportRefused(`${name} is too big to import at once (over ${String(IMPORT_TEXT_MAX / (1024 * 1024))} MB).`);
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return parsed;
  } catch {
    throw new ImportRefused(`${name} isn't valid JSON. ${NOT_AN_EXPORT}`);
  }
}

/** Whether bytes are a zip (they start with `PK\x03\x04`). */
function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** No files: an export that isn't a zip. */
const NO_FILES: ExportFile = () => Promise.resolve(undefined);

/** An uploaded export's conversations. */
export async function readConversations(bytes: Uint8Array): Promise<unknown[]> {
  return (await readExport(bytes)).conversations;
}

/**
 * An uploaded export's conversations and the files beside them: from a zip, every `conversations.json` (or
 * `conversations-NNN.json`) in it, else its one JSON file, or its JSON files when each is a fnloom chat (a zip of
 * several chats); from JSON, the conversations in it.
 */
export async function readExport(bytes: Uint8Array): Promise<{ conversations: unknown[]; file: ExportFile }> {
  if (!isZip(bytes)) return { conversations: conversationsOf(parseJson(new TextDecoder('utf-8').decode(bytes), 'The file')), file: NO_FILES };
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new ImportRefused(`The zip can't be opened. ${NOT_AN_EXPORT}`);
  }
  const files = Object.values(zip.files).filter((f) => !f.dir);
  const file: ExportFile = async (path) => {
    const found = zip.file(path);
    return found === null ? undefined : found.async('uint8array');
  };
  const wanted = files.filter((f) => /(^|\/)conversations(-\d+)?\.json$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
  const out: unknown[] = [];
  if (wanted.length > 0) {
    for (const one of wanted) out.push(...conversationsOf(parseJson(await one.async('string'), one.name)));
    return { conversations: out, file };
  }
  const json = files.filter((f) => f.name.toLowerCase().endsWith('.json') && !f.name.startsWith('files/')).sort((a, b) => a.name.localeCompare(b.name));
  if (json.length === 0) throw new ImportRefused(`There is no conversations.json in this zip. ${NOT_AN_EXPORT}`);
  for (const one of json) out.push(...conversationsOf(parseJson(await one.async('string'), one.name)));
  // several JSON files: only a zip of fnloom chats (each chat its own file)
  if (json.length > 1 && (out.length === 0 || !out.every((c) => obj(c)?.['kind'] === CHAT_EXPORT_KIND))) throw new ImportRefused(`There is no conversations.json in this zip. ${NOT_AN_EXPORT}`);
  return { conversations: out, file };
}

/** An export's conversations read into chats, each on its own. */
export function parseConversations(conversations: readonly unknown[], file: ExportFile = NO_FILES): ParsedExport {
  const source = sourceOf(conversations);
  if (source === undefined) throw new ImportRefused(conversations.length === 0 ? 'This export holds no conversations.' : NOT_AN_EXPORT);
  const read = source === 'chatgpt' ? chatgptChat : source === 'claude' ? claudeChat : fnloomChat;
  const chats: ImportedChat[] = [];
  const problems: string[] = [];
  conversations.forEach((conversation, index) => {
    try {
      chats.push(read(conversation));
    } catch (error) {
      // a newer export than this hub reads is refused whole
      if (error instanceof ImportRefused) throw error;
      const title = str(obj(conversation)?.['title']) ?? str(obj(conversation)?.['name']) ?? `Conversation ${String(index + 1)}`;
      problems.push(`“${title}” couldn't be read: ${error instanceof Error ? error.message : String(error)}.`);
    }
  });
  return { source, found: conversations.length, chats, problems, file };
}

/** An uploaded export's bytes read into chats. */
export async function parseExport(bytes: Uint8Array): Promise<ParsedExport> {
  const { conversations, file } = await readExport(bytes);
  return parseConversations(conversations, file);
}
