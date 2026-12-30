/**
 * Chats in and out from the browser (`core/chat-transfer.ts`): exporting one chat as Markdown or JSON (saved as a
 * file straight from the hub's answer), or with its files as a zip (the hub makes it; the browser downloads it from
 * the link the hub gives), exporting every chat of the person's own as a zip, and importing ChatGPT's, Claude's or a
 * fnloom chat's export: the file is uploaded (as the composer's files are), then the hub reads it into chats.
 */
import type { ChatExportFormat, ChatImportResult, ChatsExported, SessionId } from '@fnloom/core';
import { shallowRef } from 'vue';
import { ApiError } from '@ayepi/core/client';
import { Task, type Outcome } from '../../state/loaded.ts';
import { Problem } from '../../state/problems.ts';
import type { ChatApi, FileSender } from '../api.ts';
import { sendFile } from './uploads.ts';

/** Where exports go: a file saved from bytes in hand, or one downloaded from a link. */
export interface Downloads {
  save(blob: Blob, name: string): void;
  open(url: string, name: string): void;
}

/** What the transfer store is made of. */
export interface ChatTransferDeps {
  readonly api: Pick<ChatApi, 'chatExport' | 'chatsExport' | 'chatImport' | 'upload' | 'uploaded'>;
  readonly sender: FileSender;
  readonly downloads: Downloads;
  /** Called once chats were imported (the chat list reads again). */
  readonly imported?: () => void;
}

/** What an import is asked besides its file. */
export interface ImportOptions {
  readonly folder?: string | undefined;
  readonly archive: boolean;
}

/** The import's outcome in words: what was made, what was already there, what couldn't be read. */
export function importSummary(result: ChatImportResult): string {
  const chats = (n: number): string => `${String(n)} ${n === 1 ? 'chat' : 'chats'}`;
  const made = result.imported === 0 ? 'No new chats' : `${chats(result.imported)} imported into “${result.folder}”${result.archived ? ' (archived)' : ''}`;
  const extras = [
    result.skipped > 0 ? `${chats(result.skipped)} imported before, left as they are` : '',
    result.empty > 0 ? `${String(result.empty)} with nothing to import` : '',
    result.problems.length > 0 ? `${String(result.problems.length)} couldn't be read` : '',
  ].filter((part) => part !== '');
  return extras.length === 0 ? `${made}.` : `${made}; ${extras.join(', ')}.`;
}

/** Exporting and importing chats. */
export class ChatTransferStore {
  readonly #deps: ChatTransferDeps;
  readonly exporting = new Task();
  readonly importing = new Task();
  /** The last import's outcome, shown until the next. */
  readonly lastImport = shallowRef<ChatImportResult | undefined>();
  /** How far the import's upload has got (0 to 1), while it uploads. */
  readonly uploadProgress = shallowRef<number | undefined>();

  constructor(deps: ChatTransferDeps) {
    this.#deps = deps;
  }

  /**
   * Export one chat: as Markdown or JSON (saved at once), or with `files` as a zip of both and its files. Answers the
   * name of what was saved.
   */
  async exportChat(session: SessionId, format: ChatExportFormat, files: boolean): Promise<Outcome<string>> {
    return this.exporting.run(async () => {
      if (files) {
        const made = await this.#deps.api.chatsExport.call({ sessions: [session], files: true });
        this.#deps.downloads.open(made.url, made.name);
        return made.name;
      }
      const file = await this.#deps.api.chatExport.call({ session, format });
      this.#deps.downloads.save(new Blob([file.text], { type: `${file.mime};charset=utf-8` }), file.name);
      return file.name;
    }, "Couldn't export this chat.");
  }

  /** Export every chat of the person's own as a zip (with their files when asked), and download it. */
  async exportAll(files: boolean): Promise<Outcome<ChatsExported>> {
    return this.exporting.run(async () => {
      const made = await this.#deps.api.chatsExport.call(files ? { files } : {});
      this.#deps.downloads.open(made.url, made.name);
      return made;
    }, "Couldn't export your chats.");
  }

  /** Upload an export and import its conversations as chats. */
  async importFile(file: Blob, name: string, options: ImportOptions): Promise<Outcome<ChatImportResult>> {
    const outcome = await this.importing.run(async () => {
      this.uploadProgress.value = 0;
      try {
        const ref = await sendFile(this.#deps.api, this.#deps.sender, file, name, (fraction) => { this.uploadProgress.value = fraction; }, new AbortController().signal);
        this.uploadProgress.value = undefined;
        const folder = options.folder?.trim();
        try {
          return await this.#deps.api.chatImport.call({ file: ref, archive: options.archive, ...(folder === undefined || folder === '' ? {} : { folder }) });
        } catch (error) {
          // the hub says why a file isn't an export it can read: those words are the problem
          if (error instanceof ApiError && error.code === 'IMPORT_REFUSED') throw new Problem(error.message);
          throw error;
        }
      } finally {
        this.uploadProgress.value = undefined;
      }
    }, "Couldn't import that file.");
    if (outcome.ok) {
      this.lastImport.value = outcome.value;
      if (outcome.value.imported > 0) this.#deps.imported?.();
    }
    return outcome;
  }
}
