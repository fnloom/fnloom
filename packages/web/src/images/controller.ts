/**
 * The app's image actions (`IMAGE_ACTIONS`): what a click on any picture offers, and the host systems' actions run
 * with (`ImageActionHost`).
 *
 * - **The app's own:** Open large, Mark up, Add to chat, Ask about this, Download, Copy. In the composer a picture
 *   offers only Open, Mark up (which changes the chip's marks) and Download.
 * - **The systems':** each loaded build's `client({ imageActions })`, offered where its `offered` says, grouped as it
 *   says (open, chat, edit, share).
 * - **An outside picture** (from another host, after the "Load image" rule let it show) is imported into the hub first
 *   (`hub/resource_import`), and a picture the hub has no resource for (a picture drawn from the browser's own bytes)
 *   is uploaded first, so every action but Open, Download and Copy works on a hub resource.
 * - **Add to chat** outside a chat asks which chat (the open or last one, a few recent ones, or a new chat), stages the
 *   picture in that chat's composer and goes there.
 * - **Save to files** (where the person may run `fs/save_resource`): asks where under the files system's folders,
 *   then saves the picture there as the person's own run (its approval and undo as any run). A file attached to a
 *   message that isn't a picture offers the same from its chip (`saveToFiles`).
 *
 * Its two dialogs (the markup component and the chat picker) are drawn by `ImageDialogs.vue` from the requests here.
 */
import { QualifiedName, ResourceUri, type ContentRef, type Json, type Markup, type ResourceRecord, type SessionId, type SessionSummary } from '@fnloom/core';
import type { ChatStart, ImageActionHost, ImageActionView, RunOutcome } from '@fnloom/sdk';
import { z } from 'zod';
import { settledRun } from '../chat/state/table-host.ts';
import type { LoadedImageAction } from '@fnloom/sdk/client';
import { ref, shallowRef } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import { links } from '../app/routes.ts';
import type { ComposerStore } from '../chat/state/composer.ts';
import type { SessionListStore } from '../chat/state/sessions.ts';
import type { ThreadStore } from '../chat/state/thread.ts';
import { openChat } from '../chat/state/open-chat.ts';
import type { IconName } from '../ui/icons.ts';
import { isIconName } from '../components/results/visuals.ts';
import { canCopyPictures, copyPicture, downloadPicture, IMAGE_ACTION_GROUPS, type ImageActionContext, type ImageActionItem, type ImageActionsSource, type ImageChat } from '../ui/image/actions.ts';
import { stagePicture, type PictureLookup, type StageOptions } from './attach.ts';

/** The words "Ask about this" puts in the composer, with the picture attached. */
export const ASK_ABOUT = 'About this picture: ';
/** The fn that takes a picture of a web page (the web system's), which "Screenshot a page" runs. */
export const SCREENSHOT_FN = 'web/screenshot';

/** The address asked for "Screenshot a page", and how it answers. */
export interface UrlRequest {
  resolve(url: string | undefined): void;
}

/** The fn "Save to files" runs: fs saves a hub resource as a file under its folders. */
export const SAVE_TO_FILES_FN = 'fs/save_resource';

/** Where "Save to files" saves: a folder in the files folders (starting with a root's name when there are several; empty: the first root), a file name, and whether a file there may be replaced. */
export interface SaveChoice {
  readonly folder: string;
  readonly name: string;
  readonly replace: boolean;
}

/** "Save to files" asking where: the name and folder to start from, a file already there (asked again to replace it or pick another name), and how it answers. */
export interface SaveRequest {
  readonly name: string;
  readonly folder: string;
  /** The path of a file already there, when the last try found one. */
  readonly exists?: string | undefined;
  resolve(choice: SaveChoice | undefined): void;
}

/** The path a choice saves to: its folder and name. */
export function savePath(choice: Pick<SaveChoice, 'folder' | 'name'>): string {
  const folder = choice.folder.trim().replace(/^[/\\]+|[/\\]+$/g, '');
  return folder === '' ? choice.name.trim() : `${folder}/${choice.name.trim()}`;
}

/** How many recent chats the chat picker offers besides the open or last one. */
export const RECENT_CHATS = 4;

/** What the image actions use of the rest of the app. */
export interface ImageActionsDeps {
  readonly resources: PictureLookup & { importUrl(url: string): Promise<ResourceRecord> };
  readonly chat: {
    readonly sessions: Pick<SessionListStore, 'items' | 'loaded' | 'load' | 'create' | 'problem'>;
    composer(id: SessionId): Pick<ComposerStore, 'uploads' | 'text' | 'replace'>;
    thread(id: SessionId): Pick<ThreadStore, 'send' | 'invoke' | 'problem' | 'runs' | 'ensureRun'>;
    readonly renderers: { imageActions(view: ImageActionView): readonly LoadedImageAction[] };
  };
  /** Upload bytes the hub doesn't have yet (a picture drawn from the browser's own data). */
  readonly upload: (blob: Blob, name: string) => Promise<ContentRef>;
  readonly push: (to: RouteLocationRaw) => Promise<unknown>;
  readonly notify: (text: string, tone?: 'ok' | 'warn' | 'danger') => void;
  /** Read the bytes behind an address the hub doesn't hold (the browser's `fetch`, unless a test passes one). */
  readonly fetch?: (src: string) => Promise<Blob>;
  /** The browser's clipboard and downloads (tests pass their own). */
  readonly copy?: (src: string) => Promise<boolean>;
  readonly canCopy?: () => boolean;
  readonly download?: (src: string, name: string) => void;
  /** Whether the person may save a resource into the files system's folders (`fs/save_resource`); absent: never. */
  readonly canSaveToFiles?: () => boolean;
}

/** The markup component, asked for by an action: the picture, the mode, and how it answers. */
export interface MarkupRequest {
  readonly view: ImageActionView;
  readonly mode: 'show' | 'edit';
  readonly markup: Markup | undefined;
  resolve(markup: Markup | undefined): void;
}

/** A chat the picker offers. */
export interface ChatChoice {
  readonly id: SessionId;
  readonly title: string;
  /** The open or last chat. */
  readonly last: boolean;
}

/** The chat picker, asked for by "Add to chat" outside a chat: the chats offered, and how it answers. */
export interface ChatRequest {
  readonly title: string;
  readonly choices: readonly ChatChoice[];
  resolve(choice: string | undefined): void;
}

/** The app's image actions and the host they run with. */
export class ImageActionsController implements ImageActionsSource {
  readonly #deps: ImageActionsDeps;
  /** The markup component's request, while it is open. */
  readonly markupRequest = shallowRef<MarkupRequest | undefined>(undefined);
  /** The chat picker's request, while it is open. */
  readonly chatRequest = shallowRef<ChatRequest | undefined>(undefined);
  /** The address asked for "Screenshot a page", while it is asked. */
  readonly urlRequest = shallowRef<UrlRequest | undefined>(undefined);
  /** Where "Save to files" saves, while it is asked. */
  readonly saveRequest = shallowRef<SaveRequest | undefined>(undefined);
  /** The chat open now, or seen last. */
  readonly lastChat = ref<SessionId | undefined>(undefined);

  constructor(deps: ImageActionsDeps) {
    this.#deps = deps;
  }

  /** A chat was opened: it is the one "Add to chat" offers first from outside a chat. */
  seen(session: SessionId): void {
    this.lastChat.value = session;
  }

  /** A chat's own image chat (`IMAGE_CHAT`): putting a picture or words in its composer. */
  chatFor(session: SessionId, ask: (text: string, send: boolean) => Promise<boolean>): ImageChat {
    return {
      session,
      attach: (picture, options) => this.#stage(session, picture, options ?? {}),
      ask,
      run: (fn, args) => this.#runIn(session, fn, args),
    };
  }

  actions(view: ImageActionView, context: ImageActionContext): ImageActionItem[] {
    const host = this.host(context);
    const own = this.#own(view, context, host);
    if (view.where === 'composer') { return own; }
    const theirs = this.#deps.chat.renderers.imageActions(view).map((entry): ImageActionItem => ({
      id: `${entry.system}:${entry.name}`, label: entry.label, icon: iconOf(entry.icon), group: entry.group ?? 'edit',
      run: () => this.#guard(entry.label, async () => { await entry.run(await this.#inHub(view), host); }),
    }));
    // the app's first in each group, then the systems', groups in their order
    return IMAGE_ACTION_GROUPS.flatMap((group) => [...own.filter((a) => a.group === group), ...theirs.filter((a) => a.group === group)]);
  }

  /** The host image actions run with, for a picture shown where `context` says. */
  host(context: Pick<ImageActionContext, 'chat'>): ImageActionHost {
    return {
      attach: (picture, options) => this.#attach(context.chat, picture, options ?? {}),
      ask: (text, send) => this.#ask(context.chat, text, send),
      run: (fn, args) => this.#run(context.chat, fn, args),
      markup: (view, mode) => this.openMarkup(view, mode),
      openChat: async (start: ChatStart) => { await openChat({ chat: this.#deps.chat, push: this.#deps.push }, start); },
      navigate: (path) => { void this.#deps.push(path); },
      notify: (text, tone) => { this.#deps.notify(text, tone); },
    };
  }

  /** Open the markup component over a picture; resolves with the marks, or undefined when the person cancels. */
  openMarkup(view: ImageActionView, mode: 'show' | 'edit', markup?: Markup): Promise<Markup | undefined> {
    this.markupRequest.value?.resolve(undefined);
    return new Promise((resolve) => {
      this.markupRequest.value = { view, mode, markup, resolve: (marks) => { this.markupRequest.value = undefined; resolve(marks); } };
    });
  }

  /** Ask for a web page's address; undefined when the person backs out. */
  askUrl(): Promise<string | undefined> {
    this.urlRequest.value?.resolve(undefined);
    return new Promise((resolve) => {
      this.urlRequest.value = { resolve: (url) => { this.urlRequest.value = undefined; resolve(url === undefined || url.trim() === '' ? undefined : url.trim()); } };
    });
  }

  /**
   * "Screenshot a page" in a chat's composer: ask for the address, take its picture (`web/screenshot`, the person's own
   * run in that chat), open the markup component on it, and on Done stage the picture with its marks. False when the
   * person backed out or the picture couldn't be taken (the run's card says why).
   */
  async screenshot(session: SessionId): Promise<boolean> {
    const url = await this.askUrl();
    if (url === undefined) { return false; }
    const ended = await this.#runIn(session, QualifiedName.parse(SCREENSHOT_FN), { url });
    const taken = ended.ok ? ShotResult.safeParse(ended.output) : undefined;
    if (taken?.success !== true) {
      this.#deps.notify(ended.ok ? "The page's picture came back in a form the app doesn't know." : `Couldn't take a picture of the page: ${ended.problem}`, 'danger');
      return false;
    }
    const { uri, width, height, title } = taken.data;
    const src = await this.#deps.resources.pictureUrl(uri);
    const name = `${title.trim() === '' ? 'page' : title.trim().slice(0, 80)}.png`;
    const marks = await this.openMarkup({ src, uri, name, mime: 'image/png', width, height, where: 'composer' }, 'show');
    if (marks === undefined) { return false; }
    return this.#stage(session, uri, { name, preview: src, ...(marks.shapes.length === 0 ? {} : { markup: marks }) });
  }

  /** Ask where under the files system's folders to save `name`; undefined when the person backs out. */
  askSavePlace(name: string, folder = '', exists?: string): Promise<SaveChoice | undefined> {
    this.saveRequest.value?.resolve(undefined);
    return new Promise((resolve) => {
      this.saveRequest.value = {
        name, folder, exists,
        resolve: (choice) => { this.saveRequest.value = undefined; resolve(choice === undefined || choice.name.trim() === '' ? undefined : choice); },
      };
    });
  }

  /** Whether "Save to files" is offered now. */
  canSaveToFiles(): boolean {
    return this.#deps.canSaveToFiles?.() ?? false;
  }

  /**
   * "Save to files": ask where, then save the hub resource there with `fs/save_resource`, as the person's own run in
   * `chat` (else the chat they pick). Resolves whether it was saved.
   */
  async saveToFiles(chat: ImageChat | undefined, uri: ResourceUri, name: string): Promise<boolean> {
    let choice = await this.askSavePlace(name);
    for (;;) {
      if (choice === undefined) { return false; }
      const path = savePath(choice);
      // never over a file that is there unless the person said to replace it
      const ended = await this.#run(chat, QualifiedName.parse(SAVE_TO_FILES_FN), { uri, path, replace: choice.replace });
      if (ended.ok) { this.#deps.notify(`Saved to ${path}`, 'ok'); return true; }
      if (!choice.replace && /already exists/.test(ended.problem)) {
        choice = await this.askSavePlace(choice.name, choice.folder, path);
        continue;
      }
      if (ended.problem !== '') { this.#deps.notify(`Couldn't save ${name}: ${ended.problem}`, 'danger'); }
      return false;
    }
  }

  /** Ask which chat a picture goes to: the open or last one, a few recent ones, or a new chat. */
  async pickChat(title: string): Promise<string | undefined> {
    const sessions = this.#deps.chat.sessions;
    if (!sessions.loaded.value) { await sessions.load(); }
    const choices = chatChoices(sessions.items.value, this.lastChat.value);
    this.chatRequest.value?.resolve(undefined);
    return new Promise((resolve) => {
      this.chatRequest.value = { title, choices, resolve: (choice) => { this.chatRequest.value = undefined; resolve(choice); } };
    });
  }

  #own(view: ImageActionView, context: ImageActionContext, host: ImageActionHost): ImageActionItem[] {
    const composer = view.where === 'composer';
    const staged = context.staged;
    const options = (shown: ImageActionView, markup?: Markup, note?: string): StageOptions => ({
      name: shown.name, ...(shown.outside === true ? {} : { preview: shown.src }), ...(markup === undefined ? {} : { markup }), ...(note === undefined ? {} : { note }),
    });
    const items: ImageActionItem[] = [{ id: 'app:open', label: 'Open large', icon: 'maximize', group: 'open', run: context.open }];
    if (!composer) {
      items.push(
        { id: 'app:attach', label: 'Add to chat', icon: 'message-plus', group: 'chat', run: () => this.#guard('Add to chat', async () => { await this.#addToChat(context.chat, view, options(view)); }) },
        { id: 'app:ask', label: 'Ask about this', icon: 'chat', group: 'chat', run: () => this.#guard('Ask about this', async () => { await this.#addToChat(context.chat, view, options(view, undefined, ASK_ABOUT)); }) },
      );
    }
    items.push({
      id: 'app:markup', label: 'Mark up', icon: 'pen', group: 'edit',
      run: () => this.#guard('Mark up', async () => {
        if (staged !== undefined) {
          const marks = await this.openMarkup(view, 'show', staged.markup);
          if (marks !== undefined) { staged.mark(marks); }
          return;
        }
        // marks are drawn on the picture itself, not a thumbnail of it
        const full = view.uri === undefined || view.outside === true ? view : { ...view, src: await this.#deps.resources.pictureUrl(view.uri).catch(() => view.src) };
        const marks = await host.markup(full, 'show');
        if (marks !== undefined) { await this.#addToChat(context.chat, full, options(full, marks)); }
      }),
    });
    const download = this.#deps.download ?? downloadPicture;
    items.push({ id: 'app:download', label: 'Download', icon: 'download', group: 'share', run: () => { download(view.src, view.name); } });
    if (!composer && this.canSaveToFiles()) {
      items.push({
        id: 'app:save-to-files', label: 'Save to files', icon: 'folder', group: 'share',
        run: () => this.#guard('Save to files', async () => {
          const inHub = await this.#inHub(view);
          if (inHub.uri === undefined) { this.#deps.notify("This picture can't be saved to files.", 'danger'); return; }
          await this.saveToFiles(context.chat, inHub.uri, inHub.name);
        }),
      });
    }
    if (!composer && (this.#deps.canCopy ?? canCopyPictures)()) {
      items.push({
        id: 'app:copy', label: 'Copy', icon: 'copy', group: 'share',
        run: async () => { this.#deps.notify(await (this.#deps.copy ?? copyPicture)(view.src) ? 'Picture copied' : "Couldn't copy the picture", 'ok'); },
      });
    }
    return items;
  }

  /** Put a picture in a chat: the one around it, else the one the person picks. */
  async #addToChat(chat: ImageChat | undefined, view: ImageActionView, options: StageOptions): Promise<void> {
    const inHub = await this.#inHub(view);
    const picture = inHub.uri ?? inHub.ref;
    if (picture === undefined) { this.#deps.notify("This picture can't be added to a chat.", 'danger'); return; }
    await this.#attach(chat, picture, { ...options, name: inHub.name });
  }

  async #attach(chat: ImageChat | undefined, picture: ContentRef | ResourceUri, options: StageOptions): Promise<boolean> {
    if (chat !== undefined) { return chat.attach(picture, options); }
    const session = await this.#chosen('Add to which chat?');
    if (session === undefined) { return false; }
    const staged = await this.#stage(session, picture, options);
    if (staged) { await this.#deps.push(links.session(session)); }
    return staged;
  }

  async #ask(chat: ImageChat | undefined, text: string, send: boolean): Promise<boolean> {
    if (chat !== undefined) { return chat.ask(text, send); }
    const session = await this.#chosen('Ask in which chat?');
    if (session === undefined) { return false; }
    if (send) {
      const thread = this.#deps.chat.thread(session);
      if (!(await thread.send({ parts: [{ type: 'text', text }] }))) { this.#deps.notify(thread.problem.value || "Couldn't ask the agent", 'danger'); return false; }
    } else {
      this.#deps.chat.composer(session).replace(text);
    }
    await this.#deps.push(links.session(session));
    return true;
  }

  /** Run a fn in the chat around the picture, else in the one the person picks (and go there). */
  async #run(chat: ImageChat | undefined, fn: QualifiedName, args: Json): Promise<RunOutcome> {
    if (chat !== undefined) { return chat.run(fn, args); }
    const session = await this.#chosen('Run it in which chat?');
    if (session === undefined) { return { ok: false, problem: 'No chat was picked.' }; }
    const ending = this.#runIn(session, fn, args);
    await this.#deps.push(links.session(session));
    return ending;
  }

  /** Run a fn as the person's own run in a chat, and wait for it to end. */
  async #runIn(session: SessionId, fn: QualifiedName, args: Json): Promise<RunOutcome> {
    const thread = this.#deps.chat.thread(session);
    const run = await thread.invoke(fn, args);
    if (run === undefined) { return { ok: false, problem: thread.problem.value || "Couldn't run that." }; }
    return settledRun(thread, run);
  }

  /** The chat the person picks, a new one made when they ask for it; undefined when they back out. */
  async #chosen(title: string): Promise<SessionId | undefined> {
    const choice = await this.pickChat(title);
    if (choice !== 'new') { return choice; }
    const made = await this.#deps.chat.sessions.create();
    if (made === undefined) { this.#deps.notify(this.#deps.chat.sessions.problem.value || "Couldn't start a chat.", 'danger'); }
    return made;
  }

  async #stage(session: SessionId, picture: ContentRef | ResourceUri, options: StageOptions): Promise<boolean> {
    const staged = await stagePicture(this.#deps.resources, this.#deps.chat.composer(session), picture, options);
    if (!staged) { this.#deps.notify("That isn't a picture the hub holds.", 'danger'); }
    return staged;
  }

  /**
   * The picture as a hub resource: an outside picture imported by its address, a picture with only the browser's own
   * bytes uploaded and kept; one the hub has comes back as it is.
   */
  async #inHub(view: ImageActionView): Promise<ImageActionView> {
    if (view.outside !== true && (view.uri !== undefined || view.ref !== undefined)) { return view; }
    let record: ResourceRecord;
    if (view.outside === true || /^https?:/i.test(view.src)) {
      record = await this.#deps.resources.importUrl(view.src);
    } else {
      const blob = await (this.#deps.fetch ?? ((src: string) => fetch(src).then((r) => r.blob())))(view.src);
      const ref = await this.#deps.upload(blob, view.name);
      record = await this.#deps.resources.importContent(ref, view.name);
    }
    const src = await this.#deps.resources.pictureUrl(record.uri).catch(() => view.src);
    const { outside: _outside, ...rest } = view;
    return { ...rest, src, uri: record.uri, ...(record.raw === undefined ? {} : { ref: record.raw }), name: record.stat.name };
  }

  /** Run an action, telling the person when it fails. */
  async #guard(label: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      console.warn('images.action-failed', { label, error });
      this.#deps.notify(`${label} didn't work: ${error instanceof Error ? error.message : 'something went wrong'}`, 'danger');
    }
  }
}

/** What `web/screenshot` answers, as far as the composer reads it. */
const ShotResult = z.object({ uri: ResourceUri, width: z.number().int().min(1), height: z.number().int().min(1), title: z.string() });

/** The chats the picker offers: the open or last one first, then the most recent others, at most `RECENT_CHATS` more. */
export function chatChoices(items: readonly SessionSummary[], last: SessionId | undefined): ChatChoice[] {
  const active = items.filter((s) => !s.archived);
  const first = active.find((s) => s.id === last) ?? [...active].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const rest = [...active].filter((s) => s.id !== first?.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_CHATS);
  return [...(first === undefined ? [] : [{ id: first.id, title: first.title || 'Untitled chat', last: true }]), ...rest.map((s) => ({ id: s.id, title: s.title || 'Untitled chat', last: false }))];
}

/** A system's icon name, or a plain one when the app's set doesn't have it. */
function iconOf(icon: string | undefined): IconName {
  return isIconName(icon) ? icon : 'sparkles';
}
