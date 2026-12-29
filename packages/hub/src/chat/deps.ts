/**
 * What the chat module needs from the rest of the hub, as the other modules' interfaces. Each chat class takes only
 * the slice of these it uses (`Pick<ChatDeps, …>`), so its tests fake just that.
 */
import type { Logger } from '@ayepi/log';
import type { ActorId, ContentRef, IdRandom, Markup, ResourceUri, SessionId } from '@fnloom/core';
import type { PushService } from '../api/index.ts';
import type { HubSettings } from '../boot/env.ts';
import type { EventBus } from '../bus.ts';
import type { AccessService } from '../access/index.ts';
import type { Catalog } from '../catalog/index.ts';
import type { AgentLoop, Ledger, LimitResolver, LlmGateway, RunService } from '../execution/index.ts';
import type { Search, Suggester } from '../index/index.ts';
import type { LinkService } from '../link/index.ts';
import type { Decider, ModelRoles } from '../models/index.ts';
import type { HubStore } from '../store/index.ts';
import type { ChatEnv } from './env.ts';
import type { FileUses } from '../resources/uses.ts';
import type { VaultGuard } from '../vault/guard.ts';

/** The hub settings chat reads: its own slice, and the shared ones it follows. */
export interface ChatSettings {
  readonly chat: ChatEnv;
  readonly queue: Pick<HubSettings['queueEnv'], 'FNLOOM_ACTIVE_WINDOW'>;
  readonly model: Pick<HubSettings['modelEnv'], 'FNLOOM_SUGGESTIONS'>;
}

/** Everything chat uses, by the interface that provides it. */
export interface ChatDeps {
  readonly settings: ChatSettings;
  readonly log: Logger;
  readonly clock: () => number;
  /** The random part of new ids (tests pass a counter). */
  readonly random?: IdRandom;
  readonly bus: EventBus;
  readonly store: HubStore;
  readonly catalog: Catalog;
  readonly link: Pick<LinkService, 'connection' | 'connected' | 'onChange'>;
  readonly runs: RunService;
  readonly agents: Pick<AgentLoop, 'start' | 'interrupt' | 'continue'>;
  readonly limits: LimitResolver;
  readonly search: Search;
  readonly suggest: Suggester;
  /** The hub's own chat calls (suggestions picked by an LLM). */
  readonly llm: Pick<LlmGateway, 'chat'>;
  /** The hub's own decision calls (suggestions picked by a decision model), split by the model's `maxQuestions`. */
  readonly decider: Pick<Decider, 'model' | 'ask'>;
  /** The model each role uses: chat suggestions ask the Chat suggestions role's. Absent (some tests): no chat suggestions. */
  readonly roles?: Pick<ModelRoles, 'resolve'>;
  /** What a turn's limits have left: chat suggestions make their extra call only while something is. Absent (some tests): not checked. */
  readonly ledger?: Pick<Ledger, 'remaining'>;
  readonly push: Pick<PushService, 'send'>;
  /** The hub's own actor: the author of notes the hub writes into a session. */
  readonly hubActor: ActorId;
  /** What each person may see and use. */
  readonly access: Pick<AccessService, 'scope'>;
  /**
   * The room, in tokens, the prompt for a message has besides its fixed part (the session's agent model's window less
   * its output, reasoning, margin, instructions, tools and the message itself: the contextor's flexible budget), so
   * context a suggestions chooser loads into the message is sized to it. Undefined when it can't be told (no agent, no
   * planner); then only `FNLOOM_AUTOLOAD_TOKENS` holds it.
   */
  readonly promptRoom?: (input: { session: SessionId; text: string; actor: ActorId }) => Promise<number | undefined>;
  /**
   * Keeps a file the person attached as a hub resource (the resources module's import) and gives its uri, with its text
   * when it is a text file (at most `maxChars`), so the model reads it at once. Absent (some tests): files reach the
   * model by their content ref only.
   */
  readonly files?: AttachedFiles;
  /** What the files of a chat's people are used in: collected when it is shared, gone with it. Absent (some tests): none are kept. */
  readonly uses?: () => Pick<FileUses, 'collect'>;
  /**
   * The vault's guard (read when a message starts streaming): each streaming answer masks its text and its reasoning
   * through its own `StreamMask`, so a held value split across two deltas never reaches a browser. Absent (some tests):
   * streams go out as they come.
   */
  readonly vault?: { readonly guard: Pick<VaultGuard, 'stream'> | undefined };
}

/** How a sent message's files become resources the model reads (`ChatDeps.files`). */
export interface AttachedFiles {
  /**
   * Keep a sent file as a hub resource; a picture's marks (`markup`) and its marked copy (`marked`) are kept beside it
   * (`markupUri`, `markedUri`).
   */
  keep(
    file: { readonly ref: ContentRef; readonly name: string; readonly markup?: Markup; readonly marked?: ContentRef },
    who: { readonly actor: ActorId; readonly session: SessionId }, maxChars: number,
  ): Promise<{ uri: ResourceUri; text?: string; truncated?: boolean; markupUri?: ResourceUri; markedUri?: ResourceUri }>;
}
