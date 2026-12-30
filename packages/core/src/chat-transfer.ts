/**
 * Chats in and out of the hub: exporting one chat as Markdown (to read) or JSON (lossless: every message and part, and
 * a summary of each run its messages name), exporting several chats with their files as a zip, and importing the
 * conversations of another app's export (ChatGPT's or Claude's `conversations.json`, or a fnloom chat's JSON) as chats
 * of the person's own. The hub does the work (`hub/src/chat/transfer/`); the web and `hub/chat_export` use it.
 */
import { z } from 'zod';
import { ChatMessage, Participant, SessionFolder } from './records/chat.ts';
import { ContentRef } from './resources.ts';
import { ActorId, Json, QualifiedName, RunId, SessionId, Timestamp, Usd } from './primitives.ts';
import { OutcomeWire, RunStatus } from './run.ts';
import { ModelChoice } from './llm.ts';

/** How one chat is exported: Markdown, to read, or JSON, lossless. */
export const CHAT_EXPORT_FORMATS = ['markdown', 'json'] as const;
export const ChatExportFormat = z.enum(CHAT_EXPORT_FORMATS);
export type ChatExportFormat = z.infer<typeof ChatExportFormat>;

/** What a chat's JSON export says it is (`ChatExport.kind`), so an import knows it. */
export const CHAT_EXPORT_KIND = 'fnloom-chat';
/** The version of the JSON export's shape. */
export const CHAT_EXPORT_VERSION = 1;

/** Export one chat. */
export const ChatExportArgs = z.object({
  session: SessionId.describe('The chat to export, by its key (`ses_…`): the person\'s own or one shared with them.'),
  format: ChatExportFormat.optional().describe('`markdown` (the default): the conversation to read, each message under who wrote it and when, files and fn calls named. `json`: lossless, every message with all its parts and a summary of each run, for keeping or importing into another hub.'),
});
export type ChatExportArgs = z.infer<typeof ChatExportArgs>;

/** One chat exported: the file's name, type and text. */
export const ChatExportFile = z.object({
  name: z.string().describe('A file name for it: the chat\'s title and the extension.'),
  mime: z.string(),
  text: z.string().describe('The export itself.'),
  messages: z.number().int().min(0).describe('How many messages it holds.'),
});
export type ChatExportFile = z.infer<typeof ChatExportFile>;

/** A run a chat's messages name, as its JSON export keeps it: what ran, how it ended, what it cost. */
export const ChatExportRun = z.object({
  id: RunId,
  fn: QualifiedName,
  status: RunStatus,
  parent: RunId.optional(),
  args: Json,
  /** What it gave back (its value or error, as the run keeps it). */
  outcome: OutcomeWire.optional(),
  cost: Usd,
  totalCost: Usd,
  createdAt: Timestamp,
  endedAt: Timestamp.optional(),
});
export type ChatExportRun = z.infer<typeof ChatExportRun>;

/** A chat's JSON export (`format: json`). */
export const ChatExport = z.object({
  kind: z.literal(CHAT_EXPORT_KIND),
  version: z.number().int().min(1),
  exportedAt: Timestamp,
  chat: z.object({
    id: SessionId,
    title: z.string(),
    agent: QualifiedName,
    model: ModelChoice.optional(),
    owner: ActorId,
    folder: z.string().optional(),
    archived: z.boolean(),
    imported: z.string().optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  }),
  /** Everyone in the chat, by name. */
  people: z.array(z.object({ actor: ActorId, name: z.string(), role: Participant.shape.role })),
  /** Every message, oldest first, with all its parts (also those the chat hides). */
  messages: z.array(ChatMessage),
  /** The runs the messages name, oldest first. */
  runs: z.array(ChatExportRun),
});
export type ChatExport = z.infer<typeof ChatExport>;

/** Export several chats as a zip: each as Markdown and JSON, and their files when asked. */
export const ChatsExportArgs = z.object({
  /** The chats to export; absent: every chat of the person's own (archived ones too). */
  sessions: z.array(SessionId).min(1).max(1_000).optional(),
  /** Put the files the messages hold in the zip, which the Markdown links to. */
  files: z.boolean().optional(),
});
export type ChatsExportArgs = z.infer<typeof ChatsExportArgs>;

/** The zip made, and a link to download it. */
export const ChatsExported = ContentRef.extend({
  url: z.string(),
  name: z.string(),
  chats: z.number().int().min(0),
  /** Files that couldn't be put in the zip (their bytes are gone), named in its `missing-files.txt`. */
  missingFiles: z.number().int().min(0),
});
export type ChatsExported = z.infer<typeof ChatsExported>;

/** Where imported conversations come from. */
export const CHAT_IMPORT_SOURCES = ['chatgpt', 'claude', 'fnloom'] as const;
export const ChatImportSource = z.enum(CHAT_IMPORT_SOURCES);
export type ChatImportSource = z.infer<typeof ChatImportSource>;

/** Each source by name, as the person reads it. */
export const CHAT_IMPORT_SOURCE_NAMES: Readonly<Record<ChatImportSource, string>> = { chatgpt: 'ChatGPT', claude: 'Claude', fnloom: 'fnloom' };

/** The folder imported chats go in when the person names none. */
export const CHAT_IMPORT_FOLDERS: Readonly<Record<ChatImportSource, string>> = { chatgpt: 'From ChatGPT', claude: 'From Claude', fnloom: 'Imported' };

/** Import the conversations of an uploaded export. */
export const ChatImportArgs = z.object({
  /** The uploaded export: ChatGPT's or Claude's export zip, the `conversations.json` in it, or a fnloom chat's JSON export. */
  file: ContentRef,
  /** The folder the chats go in (absent: `From ChatGPT`, `From Claude` or `Imported`). */
  folder: SessionFolder.optional(),
  /** Archive them (the default), so they don't fill the chat list; they are still found, opened and continued. */
  archive: z.boolean().optional(),
});
export type ChatImportArgs = z.infer<typeof ChatImportArgs>;

/** The most problems an import names. */
export const CHAT_IMPORT_PROBLEMS_MAX = 20;

/** What an import did. */
export const ChatImportResult = z.object({
  source: ChatImportSource,
  /** Conversations found in the file. */
  found: z.number().int().min(0),
  /** Chats made. */
  imported: z.number().int().min(0),
  /** Conversations imported before (from the same export, or an earlier one), left as they are. */
  skipped: z.number().int().min(0),
  /** Conversations with nothing to import (no message with text). */
  empty: z.number().int().min(0),
  /** Conversations that couldn't be read, each with why (the first few). */
  problems: z.array(z.string()),
  folder: SessionFolder,
  archived: z.boolean(),
  /** The newest chat made, to open. */
  newest: SessionId.optional(),
});
export type ChatImportResult = z.infer<typeof ChatImportResult>;
