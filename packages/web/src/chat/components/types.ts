/**
 * Prop and event shapes the chat's components share, and the handles their owners hold (what each exposes). They
 * live here, not in the components, so plain TypeScript (and lint) sees them.
 */
import type { Approval, ApprovalId, ApprovalPreview, Json, ProposalAsk, QualifiedName } from '@fnloom/core';
import type { AnyViews } from '@fnloom/sdk';
import type { Component } from 'vue';
import type { IconName } from '../../ui/index.ts';
import type { RunView } from '../logic/runs.ts';

/** Which kind of renderer a view mounts: a fn's, an attachment's, a custom input, a mention card or a resource viewer. */
export type RenderKind = keyof AnyViews;

/** A system's renderer and the props to mount it with: the SDK's view for its kind (see `AnyViews`). */
export interface RenderView<K extends RenderKind = RenderKind> {
  readonly component: Component;
  readonly props: AnyViews[K];
}

/** What a message's action bar can offer. */
export type MessageAction = 'copy' | 'reply' | 'edit' | 'continue' | 'retry' | 'undo' | 'branch' | 'details' | 'tree' | 'link' | 'crawl' | 'helpful' | 'unhelpful';

/** What the chat header's tools and overflow menu offer. */
export type HeaderAction = 'rename' | 'tree' | 'undo' | 'settings' | 'people' | 'archive' | 'delete' | 'shortcuts' | 'debug' | 'compact' | 'export';

/** One approval as the tray shows it. */
export interface ApprovalView {
  readonly id: ApprovalId;
  readonly fn: QualifiedName;
  readonly description: string;
  readonly args: Json | undefined;
  /** What the run will do, from its system. */
  readonly preview?: ApprovalPreview | undefined;
  /** Whether the answer may be remembered past this run. */
  readonly rememberable: boolean;
  /** The form the approver fills (a proposal's `ask`, build 9). */
  readonly ask?: ProposalAsk | undefined;
  /** The subagent whose call asks (its chat, title and `hub/subagent` run), named on the card. */
  readonly subagent?: Approval['subagent'];
  /** When the card was raised: its wait counts from here. */
  readonly raisedAt?: number;
  /** The approval as the hub served it: the card's Edit and the fn's system's own view need it. */
  readonly record?: Approval;
  /** The time the waiting chat or subagent has left, paused while it waits. */
  readonly timeLeft?: number | undefined;
}

/** A starter on an empty chat: what it says, and what tapping it sends. */
export interface Starter {
  readonly key: string;
  readonly title: string;
  readonly text: string;
  readonly icon: IconName;
}

/** The thread's scroller. */
export interface ScrollerHandle {
  /** Go to the bottom and follow new content again. */
  toBottom(smooth?: boolean): void;
  /** Bring an element of the thread into view by id; whether it was found. */
  reveal(id: string): boolean;
}

/** The composer. */
export interface ComposerHandle {
  focus(): void;
}

/** The session list. */
export interface SessionListHandle {
  focusSearch(): void;
}

/** An editable title. */
export interface TitleHandle {
  start(): Promise<void>;
}

/** One step of a group of fn calls, as `RunGroup` draws it: the reasoning between calls, or the calls made together. */
export type GroupStep =
  | { readonly kind: 'reasoning'; readonly key: string; readonly text: string }
  | { readonly kind: 'runs'; readonly key: string; readonly runs: readonly RunView[] };
