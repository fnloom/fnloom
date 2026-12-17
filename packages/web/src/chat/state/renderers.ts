/**
 * Systems' renderers in the chat. The hub lists each system's client build in the capabilities (`clients`); this
 * loads each once per build hash into the SDK's `ClientRuntime`, which looks renderers up by fn, kind, attachment,
 * input type, mention provider and resource format, and builds their props from the thread's wire JSON decoded with
 * each contract's gin types. Renderers talk back through a `ClientBridge` made of the open
 * thread (actions, form submissions and live delivery state) and the capabilities (whether a system is online).
 *
 * A build that fails to load is marked failed, and its fns fall back to the default card.
 */
import {
  QualifiedName, SystemName, type ChatCapabilities, type DeliveryId, type Json, type MentionHover, type MessagePart, type ResultTable,
} from '@fnloom/core';
import type { InputMount } from '@fnloom/sdk';
import type { ResultFacts, Run } from '@fnloom/core';
import { ClientRuntime, type ClientBridge, type LoadedImageAction, type PageWire, type VisualOption } from '@fnloom/sdk/client';
import type { ImageActionView, ResultItemEntry, ResultItemView, WireViews } from '@fnloom/sdk';
import { shallowRef } from 'vue';
import type { RenderView } from '../components/types.ts';
import { runError, runResult, shownStatus, type RunView } from '../logic/runs.ts';
import type { ThreadStore } from './thread.ts';

/** An attachment part of a message. */
type AttachmentPart = Extract<MessagePart, { type: 'attachment' }>;
/** A mention part of a message. */
type MentionPart = Extract<MessagePart, { type: 'mention' }>;

/** Where a system's client build is. */
export type ClientStatus = 'loading' | 'ready' | 'failed';

/** What the renderers need from the rest of the chat. */
export interface RendererDeps {
  /** The thread renderers act in. */
  readonly thread: () => ThreadStore | undefined;
  readonly online: (system: string) => boolean;
  /** Import a client build into the runtime (the runtime's own `load`, unless a test passes one). */
  readonly load?: (runtime: ClientRuntime, url: string) => Promise<void>;
  /** Give builds the chat's Vue and SDK, once, before the first load. */
  readonly share?: () => Promise<void>;
}

/** The chat's system renderers. */
export class RendererHub {
  readonly runtime: ClientRuntime;
  readonly #deps: RendererDeps;
  readonly #bridge: ClientBridge;
  readonly #hashes = new Map<string, string>();
  /**
   * Older approved builds instances keep (capabilities entries with `instances`), each in a runtime of its own, since a
   * runtime holds one build per system: by build hash, and which build each `system/instance` uses.
   */
  readonly #kept = new Map<string, { runtime: ClientRuntime; status: ClientStatus }>();
  #byInstance = new Map<string, string>();
  #shared: Promise<void> | undefined;

  /** Each system's build status. */
  readonly status = shallowRef<ReadonlyMap<string, ClientStatus>>(new Map());
  /** Bumped when a build finishes loading, so lookups made before it run again. */
  readonly version = shallowRef(0);

  constructor(deps: RendererDeps) {
    this.#deps = deps;
    const bridge: ClientBridge = {
      online: (system) => deps.online(system),
      act: ({ system, action, input, run }) => Promise.resolve().then(() => this.#thread().act(SystemName.parse(system), action, input, run)),
      submit: async ({ run, value }) => {
        const delivery = await this.#thread().submit(run, value);
        if (delivery === undefined) { throw new Error("Couldn't submit that."); }
        return delivery;
      },
      // a fn renderer's own run started it (a card's "Run again" of the same fn): the hub may take that as its approval
      invoke: async ({ fn, args, run: from }) => {
        const rerunOf = from === undefined ? undefined : this.#thread().runs.value.get(from)?.fn === fn ? from : undefined;
        const run = await this.#thread().invoke(fn, args, undefined, rerunOf);
        if (run === undefined) { throw new Error("Couldn't run that."); }
        return run;
      },
      follow: (delivery: DeliveryId, status) => Promise.resolve().then(() => this.#thread().follow(delivery, status)),
    };
    this.#bridge = bridge;
    this.runtime = new ClientRuntime(bridge);
  }

  /**
   * Load the builds listed in the capabilities that are new or changed: each system's own into the main runtime (by
   * system), and the older builds instances keep each into a runtime of its own (by build hash, so two instances of one
   * system with different builds never swap one for the other).
   */
  async sync(clients: ChatCapabilities['clients']): Promise<void> {
    const own = clients.filter((c) => c.instances === undefined);
    const kept = clients.filter((c) => c.instances !== undefined);
    this.#byInstance = new Map(kept.flatMap((c) => (c.instances ?? []).map((instance) => [`${c.system}/${instance}`, c.hash] as const)));
    // a kept build no instance is listed with any more is let go, so the page holds only builds it can still use
    const listed = new Set(kept.map((c) => c.hash));
    let dropped = false;
    for (const hash of this.#kept.keys()) { if (!listed.has(hash)) { this.#kept.delete(hash); dropped = true; } }
    if (dropped) { this.version.value++; }
    // what to load is claimed before anything is awaited, so two syncs at once never load one build twice
    const changed = own.filter((c) => this.#hashes.get(c.system) !== c.hash);
    for (const c of changed) { this.#hashes.set(c.system, c.hash); this.#setStatus(c.system, 'loading'); }
    const fresh = kept.filter((c) => !this.#kept.has(c.hash)).map((c) => {
      const entry: { runtime: ClientRuntime; status: ClientStatus } = { runtime: new ClientRuntime(this.#bridge), status: 'loading' };
      this.#kept.set(c.hash, entry);
      return { c, entry };
    });
    if (changed.length === 0 && fresh.length === 0) { return; }
    this.#shared ??= this.#deps.share?.() ?? Promise.resolve();
    await this.#shared;
    const load = this.#deps.load ?? ((runtime, url) => runtime.load(url).then(() => undefined));
    await Promise.all([
      ...changed.map(async (c) => {
        try {
          await load(this.runtime, c.url);
          if (this.#hashes.get(c.system) === c.hash) { this.#setStatus(c.system, 'ready'); }
          this.version.value++;
        } catch (error) {
          console.error('chat.renderer.load-failed', { system: c.system, url: c.url, error });
          if (this.#hashes.get(c.system) === c.hash) { this.#setStatus(c.system, 'failed'); }
        }
      }),
      ...fresh.map(async ({ c, entry }) => {
        try {
          await load(entry.runtime, c.url);
          entry.status = 'ready';
        } catch (error) {
          console.error('chat.renderer.load-failed', { system: c.system, instances: c.instances, url: c.url, error });
          entry.status = 'failed';
        }
        this.version.value++;
      }),
    ]);
  }

  /**
   * A run's renderer and its view: its status as the chat shows it (`waiting` while it waits on the person's answer),
   * args, outcome, progress and the session state fields its fn declared, decoded by the runtime with the fn's gin
   * types. Undefined while the run's record (its args) hasn't arrived, when no renderer is loaded for it, or when its
   * values don't fit the fn's types (the default card draws it then).
   */
  fnView(run: RunView, state: Readonly<Record<string, Json>>): RenderView<'fn'> | undefined {
    this.#track();
    if (run.args === undefined) { return undefined; }
    const result = runResult(run);
    const error = runError(run);
    return this.runtime.fnView({
      fn: run.fn, kind: run.kind === undefined || run.kind === 'native' ? undefined : run.kind, run: run.id, status: shownStatus(run), args: run.args, state,
      ...(result === undefined ? {} : { result }), ...(error === undefined ? {} : { error }), ...(run.progress === undefined ? {} : { progress: run.progress }),
    });
  }

  /**
   * A finished run's result renderer (`client({ results })`, by its fn or kind) and its view, titled as the chat names
   * the run. Undefined until the run is done with a result, or when no build has one for it.
   */
  resultView(run: RunView, title: string): RenderView<'result'> | undefined {
    this.#track();
    const result = runResult(run);
    if (run.status !== 'done' || run.args === undefined || result === undefined) { return undefined; }
    return this.runtime.resultView({
      fn: run.fn, kind: run.kind === undefined || run.kind === 'native' ? undefined : run.kind, run: run.id, args: run.args, result, title,
    });
  }

  /**
   * A waiting run's approval drawn by its fn's system (`client({ approvals })`), answered through `answer` (the app's
   * own path). Undefined when no loaded build has one for the fn, or the args don't fit its types (the app's card shows).
   */
  approvalView(wire: WireViews['approval']): RenderView<'approval'> | undefined {
    this.#track();
    return this.runtime.approvalView(wire);
  }

  /** Whether a loaded build draws a fn's approvals (`client({ approvals })`). */
  drawsApproval(fn: QualifiedName): boolean {
    this.#track();
    return this.runtime.drawsApproval(fn);
  }

  /** Whether a loaded build draws the results of a fn kind (a saved widget's kind): the fn page shows its latest run so. */
  drawsKind(kind: QualifiedName): boolean {
    this.#track();
    return this.runtime.drawsKind(kind);
  }

  /** A stored run's result drawn by its fn's or kind's renderer (the fn page's latest run); undefined when none draws it. */
  storedResultView(run: Pick<Run, 'id' | 'fn' | 'kind' | 'args' | 'outcome'>, title: string): RenderView<'result'> | undefined {
    this.#track();
    if (run.outcome?.status !== 'done') { return undefined; }
    return this.runtime.resultView({ fn: run.fn, kind: run.kind === 'native' ? undefined : run.kind, run: run.id, args: run.args, result: run.outcome.result ?? null, title });
  }

  /** A system page's component and props (`/s/<system>/<page>`), once its system's build has loaded. */
  pageView(system: string, page: string, wire: PageWire): RenderView<'page'> | undefined {
    this.#track();
    return this.runtime.pageView(system, page, wire);
  }

  /**
   * An attachment's renderer and view, if a build has one and the data fits its type: the build of the instance that
   * made it when that instance keeps one of its own (an older build than the system's), else the system's, and the
   * other one when the first can't draw it.
   */
  attachmentView(part: AttachmentPart): RenderView<'attachment'> | undefined {
    this.#track();
    const wire = { attachment: part.attachment, data: part.data, title: part.title };
    const own = this.#instanceRuntime(part);
    return own?.attachmentView(wire) ?? this.runtime.attachmentView(wire);
  }

  /**
   * Why no renderer draws an attachment, for the console and the card's fallback: its system's build is still
   * loading, failed to load, isn't offered, or the data doesn't fit the attachment's type in the build.
   */
  attachmentMiss(part: AttachmentPart): 'loading' | 'failed' | 'no-build' | 'unfit' {
    this.#track();
    const system = part.attachment.split('/')[0] ?? '';
    const kept = part.instance === undefined ? undefined : this.#byInstance.get(`${system}/${part.instance}`);
    const status = kept === undefined ? this.status.value.get(system) : this.#kept.get(kept)?.status;
    if (status === 'loading') { return 'loading'; }
    if (status === 'failed') { return 'failed'; }
    if (status === undefined) { return 'no-build'; }
    return 'unfit';
  }

  /** The runtime of the older build kept by the instance that made a part, when it keeps one and it loaded. */
  #instanceRuntime(part: AttachmentPart): ClientRuntime | undefined {
    if (part.instance === undefined) { return undefined; }
    const system = part.attachment.split('/')[0] ?? '';
    const hash = this.#byInstance.get(`${system}/${part.instance}`);
    const entry = hash === undefined ? undefined : this.#kept.get(hash);
    return entry?.status === 'ready' ? entry.runtime : undefined;
  }

  /** A custom input for a named type (`fs/Entry`), with its system's client and its value codec; the form adds the value and problems. */
  inputView(type: string): InputMount | undefined {
    this.#track();
    const name = QualifiedName.safeParse(type);
    return name.success ? this.runtime.inputView(name.data) : undefined;
  }

  /** A mention provider's custom hover card, with what its `hover` returned (undefined while loading or gone). */
  mentionView(part: MentionPart, hover: MentionHover | undefined): RenderView<'mention'> | undefined {
    this.#track();
    return this.runtime.mentionView({ provider: part.provider, label: part.label, target: part.target, hover });
  }

  /**
   * The visuals loaded builds contribute to a registry that fit a table, best fit first, each with the label and icon
   * its contract gives it (`ClientRuntime.visuals`).
   */
  contributedVisuals(registry: QualifiedName, table: ResultTable, facts: ResultFacts): readonly VisualOption[] {
    this.#track();
    return this.runtime.visuals(registry, table, facts);
  }

  /** The items loaded builds add to a plain result table's 3-dot menu that a result offers (`ClientRuntime.resultItems`). */
  resultItems(view: ResultItemView): readonly ResultItemEntry[] {
    this.#track();
    return this.runtime.resultItems(view);
  }

  /** The actions loaded builds add to a picture that it offers (`ClientRuntime.imageActions`). */
  imageActions(view: ImageActionView): readonly LoadedImageAction[] {
    this.#track();
    return this.runtime.imageActions(view);
  }

  /** Read the version, so a lookup inside a computed or render runs again when a build loads. */
  #track(): number {
    return this.version.value;
  }

  #thread(): ThreadStore {
    const thread = this.#deps.thread();
    if (thread === undefined) { throw new Error('No chat is open.'); }
    return thread;
  }

  #setStatus(system: string, status: ClientStatus): void {
    const next = new Map(this.status.value);
    next.set(system, status);
    this.status.value = next;
  }
}

