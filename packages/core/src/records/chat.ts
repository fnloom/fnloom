/** Sessions, messages, presence and what the chat UI may offer. */
import { z } from 'zod';
import { LimitHit, TurnLimitOverrides } from '../limits.ts';
import { ModelInfo } from '../admin.ts';
import { GinTypeDef } from '../gin.ts';
import { LlmMessage } from '../llm.ts';
import { DICTATION_ENGINES, TranscriptionStreaming } from '../model-calls.ts';
import { ChatModeType, Detail, GraphSelection } from '../modes.ts';
import { CommandArg, HookBlock } from '../manifest.ts';
import { ActorId, InstanceName, Json, MessageId, ModelCallId, QualifiedName, RunId, SessionId, SystemName, Timestamp, TurnId } from '../primitives.ts';
import { ContentRef, Link, ResourceUri } from '../resources.ts';
import { Markup } from '../markup.ts';
import { SystemStatus } from './systems.ts';
import { SuggestionRecord } from '../suggestions.ts';
import { RunStatus } from '../run.ts';
import { Display } from '../run.ts';
import { AnnouncedSystems, SystemChange, SystemInstancesChange } from './announced.ts';
import { ChatInstance } from './chat-instances.ts';
import { CompareFork, KeptVariant, SessionSettings } from './compare.ts';
import { Citation, CitationsTold, InstructionsTold } from './citations.ts';
import { CompactionSettings, SessionCompacted } from './compaction.ts';
import { ReceivedFrom } from '../chat-messages.ts';
import { NotifiedVia } from '../notify-me.ts';
import { SubagentScope } from '../subagent.ts';
import { PlanScope } from '../plan-research.ts';
import { ChatSuggestions } from '../chat-suggestions.ts';
import { SessionCost } from '../spending.ts';

export * from './announced.ts';
export * from './chat-instances.ts';
export * from './citations.ts';
export * from './compare.ts';
export * from './compaction.ts';

/** How a person wants to hear about a session's messages. */
export const NotifyChoice = z.enum(['all', 'replies', 'none']);
export type NotifyChoice = z.infer<typeof NotifyChoice>;

/**
 * Someone in a session: its `owner` (everything), a `member` (a person it is shared with who may send messages and
 * stop its work), a `viewer` (a person it is shared with who only reads it), or an `agent` that answers.
 */
export const Participant = z.object({ actor: ActorId, role: z.enum(['owner', 'member', 'viewer', 'agent']), notify: NotifyChoice, joinedAt: Timestamp });
export type Participant = z.infer<typeof Participant>;

/** What a person a chat is shared with may do there: read it (`view`), or read it and send in it (`send`). */
export const CHAT_ACCESS = ['view', 'send'] as const;
export const ChatAccess = z.enum(CHAT_ACCESS);
export type ChatAccess = z.infer<typeof ChatAccess>;

/**
 * A chat shared with a person (`sharing.people`), kept beside the session's participants (which say what each may
 * do) so the chats shared with a person are found by person, without reading every session.
 */
export const SessionShare = z.object({ session: SessionId, user: ActorId, access: ChatAccess, by: ActorId, at: Timestamp });
export type SessionShare = z.infer<typeof SessionShare>;

/** Someone in a chat, by name, as the people in it see them (`sessionPeople`). */
export const SessionPerson = z.object({ actor: ActorId, name: z.string(), email: z.string().optional(), role: Participant.shape.role });
export type SessionPerson = z.infer<typeof SessionPerson>;

/** The most people an imported chat names by name (`ImportedView.people`). */
export const IMPORTED_PEOPLE_MAX = 500;

/**
 * What an imported fnloom chat shows as it was on the hub it came from (`chat-transfer.ts`): the names of the people in
 * it who aren't on this hub (each stands in its messages and people list under an id of its own that no one signs in
 * as, so importing a chat shares it with no one), and the chat's cost there. The cost is shown, never charged: the
 * imported model calls aren't this hub's spend, so they stay out of its ledger, budgets and spending reports. The model
 * its agent last called there shows too, until it calls one here.
 */
/** The model a chat's agent last called, as its model tag says (`ChatModelView.last`). */
export const ImportedLastCall = z.object({ model: z.string(), provider: z.string(), at: Timestamp, routedTo: z.string().optional() });
export type ImportedLastCall = z.infer<typeof ImportedLastCall>;

export const ImportedView = z.object({
  people: z.array(z.object({ actor: ActorId, name: z.string(), email: z.string().optional() })).max(IMPORTED_PEOPLE_MAX),
  cost: SessionCost.optional(),
  /** The model its agent last called there, until it calls one here. */
  lastCall: ImportedLastCall.optional(),
});
export type ImportedView = z.infer<typeof ImportedView>;

/** A session's state. */
export const SessionStatus = z.enum(['idle', 'running', 'paused']);
export type SessionStatus = z.infer<typeof SessionStatus>;

/**
 * What the planner put in a session's fixed region (the agent's instructions, its injected section, the `<systems>`
 * list) at a turn: a hash of the region's text and the injected items in it. The region is worked out at the start of
 * a turn and kept for every step of it, so the cached prefix stays the same; at the next turn it is rebuilt, and the
 * stamp rewritten, only when what it would say has changed (a system went off, an admin switched an item, an approval
 * landed, a dynamic item's text changed). A change costs one cache miss.
 */
export const FixedRegionStamp = z.object({ hash: z.string(), injected: z.array(QualifiedName), at: TurnId });
export type FixedRegionStamp = z.infer<typeof FixedRegionStamp>;

/** The longest folder name a chat can be filed under. */
export const SESSION_FOLDER_MAX = 60;
/** The name of a folder in the chat list (`Work`, `Trips`): one line, trimmed, never blank. */
export const SessionFolder = z.string().trim().min(1).max(SESSION_FOLDER_MAX).refine((name) => !/[\r\n]/.test(name), 'A folder name is one line.');
export type SessionFolder = z.infer<typeof SessionFolder>;

/** The longest `Session.imported` mark: a source and the conversation's id there. */
export const SESSION_IMPORTED_MAX = 300;

/**
 * A chat. Its agent answers every person's message, with one person in it or several (a chat its owner shared): a
 * reply to an agent's message is answered by that agent, every agent answers a reply-all, and a reply to another
 * person's message is between people, answered by no agent unless it is a reply-all (`chat/reply.ts`).
 */
export const Session = z.object({
  id: SessionId,
  title: z.string(),
  owner: ActorId,
  /** Who answers and how: the agent, its model, chat mode, contextor, fn mode, systems and system prompt here. */
  ...SessionSettings.shape,
  /** What the graph contextor chose last, rewritten every cycle. */
  selection: GraphSelection.optional(),
  participants: z.array(Participant),
  /**
   * A/B compare: the chat this session is a fork of, for one variant of a compared message (`fork` says which). A fork
   * is never listed; its answer joins its chat only when the person chooses it.
   */
  forkOf: SessionId.optional(),
  fork: CompareFork.optional(),
  /**
   * A subagent's own chat (`hub/subagent`): the run it answers for (`subagentOf`, a column so lists can leave it out),
   * and how deep it is and what it may use (`subagent`). It is never listed; its approvals show in `subagent.chat`.
   */
  subagentOf: RunId.optional(),
  subagent: SubagentScope.optional(),
  /**
   * A branch ("Branch from here"): the chat it was copied from (a column, so the chats branched from one are found), and
   * the message it was branched at. A branch is a chat of its own (listed, shared and deleted on its own); its copied
   * messages keep their cards, which read the runs of the chat it came from (`SessionService.throughBranches`).
   */
  branchOf: SessionId.optional(),
  branchAt: MessageId.optional(),
  /**
   * The plan agent's own chat (`hub/plan_research`): the plan it researches and what its research may do. Set with
   * `subagent` (it is a subagent of the research run); its own tools find their plan here, and the hub holds it to reads.
   */
  plan: PlanScope.optional(),
  /** The agent's loaded fns and context so far. */
  tools: z.array(QualifiedName),
  context: z.array(QualifiedName),
  /**
   * The detail `hub/load` was asked to keep a loaded fn or context item at, by name. An item not here is shown at the
   * chat mode's own detail for what a session loads (a context item: whole).
   */
  loadDetails: z.record(QualifiedName, Detail).optional(),
  /** The fns and context the hub has suggested in this chat so far: each is suggested once, never again. */
  suggested: z.array(QualifiedName).optional(),
  /** What the model has been told about the systems: absent until the first turn takes the snapshot. */
  announcedSystems: AnnouncedSystems.optional(),
  /** What the model has been told about citations: absent until the first turn takes the snapshot. */
  citationsTold: CitationsTold.optional(),
  /**
   * What the model has been told of the chat's own instructions (`SessionSettings.instructions`): their text (absent:
   * none), and the compaction in force then. They are told again when they change, or when a compaction since has
   * summarized the message that told them.
   */
  instructionsTold: InstructionsTold.optional(),
  /** The fixed region the planner last built (instructions, injected section, systems list): rebuilt at a turn only when it changes. */
  fixed: FixedRegionStamp.optional(),
  status: SessionStatus,
  /**
   * The conversation the next agent iteration continues: every message, also those a compaction stands for (the model
   * reads `compacted.text` in place of the first `compacted.upTo`).
   */
  transcript: z.array(LlmMessage),
  /** The compaction in force: the model reads its summary in place of the transcript's first `upTo` messages. */
  compacted: SessionCompacted.optional(),
  /** This chat's own turn limits, set by its owner "from now on" within the admin's ceilings (`limits.ts`). */
  turnLimits: TurnLimitOverrides.optional(),
  /** This chat's own compaction settings (each left out comes from the person, the admin, then the hub). */
  compactionSettings: CompactionSettings.optional(),
  /**
   * How far the hub index holds this compacted chat's exchanges (`hub/chat_search`): the person's message that starts
   * the newest exchange indexed, and when it was written. The next pass reads the chat from there on, not from its start.
   */
  messagesIndexed: z.object({ message: MessageId, at: Timestamp }).optional(),
  /**
   * "Only answer when someone addresses it" (its owner's switch, off unless set): the agent answers only a message that
   * replies to one of its messages, is sent with Reply all, or names it with `@` (`addressesAgent`).
   */
  addressedOnly: z.boolean().optional(),
  /**
   * The next messages offered after the last agent turn (chat suggestions, `chat-suggestions.ts`), kept so a reload
   * shows them; the next message clears them.
   */
  chatSuggestions: ChatSuggestions.optional(),
  /**
   * The folder its owner files it under in the chat list; absent for a chat in no folder. A folder is only this name:
   * it exists while a chat is in it.
   */
  folder: SessionFolder.optional(),
  /**
   * A chat imported from another app's export (`chat-transfer.ts`): where it came from and the conversation's id there,
   * as `<source>:<id>` (`chatgpt:…`, `claude:…`, `fnloom:…`), so importing the same export again skips it.
   */
  imported: z.string().max(SESSION_IMPORTED_MAX).optional(),
  /** An imported fnloom chat's people and cost as they were where it came from (`ImportedView`). */
  importedView: ImportedView.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  archived: z.boolean(),
});
export type Session = z.infer<typeof Session>;

/**
 * Whether a message's text names a chat's agent with `@`: `@agent`, or `@` and the agent fn's own name with its words
 * joined by spaces, `_` or `-` (`hub/chat` → `@chat`, `crm/deal_coach` → `@deal coach` or `@deal_coach`), in any case.
 */
export function addressesAgent(text: string, agent: string): boolean {
  const words = agent.slice(agent.indexOf('/') + 1).split(/[_.\s-]+/).filter((word) => word !== '').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const name = words.length === 0 ? 'agent' : `(?:agent|${words.join('[\\s_-]+')})`;
  return new RegExp(`(?:^|[^\\w@])@${name}(?!\\w)`, 'i').test(text);
}

/** The parts of a session a list shows, with its participants: a chat shared with others says so, and stays live. */
export const SessionSummary = Session.pick({ id: true, title: true, owner: true, agent: true, participants: true, addressedOnly: true, status: true, createdAt: true, updatedAt: true, archived: true, folder: true });
export type SessionSummary = z.infer<typeof SessionSummary>;

/**
 * "Branch from here" (`branchSession`): a new chat with the history of `session` up to `message`. `through` keeps the
 * message's whole turn (the person's message and its answer); `before` stops just before the turn, for editing or
 * retrying a message in a new branch, so the old answers stay where they are.
 */
export const BranchKeep = z.enum(['through', 'before']);
export type BranchKeep = z.infer<typeof BranchKeep>;
export const BranchStart = z.object({ session: SessionId, message: MessageId, keep: BranchKeep.optional() });
export type BranchStart = z.infer<typeof BranchStart>;

/** What the hub adds to a message by itself. */
export const ExtraKind = z.enum(['local-time', 'suggested-context', 'suggested-fns']);
export type ExtraKind = z.infer<typeof ExtraKind>;

const TextPart = z.object({ type: z.literal('text'), text: z.string() });
/** Something picked with `@`: the chat shows `label` as a chip; the LLM gets `text` (written at send time) in its place. */
const MentionPart = z.object({ type: z.literal('mention'), provider: QualifiedName, label: z.string(), target: Json, text: z.string() });
const CommandPart = z.object({ type: z.literal('command'), context: QualifiedName, args: z.record(z.string(), z.string()) });
/**
 * A file the person attached. The hub keeps it as a hub resource when the message is sent and writes `uri` (what the
 * model reads it by, in one call: `hub/resource_read`, or `hub/resource_send` for a picture), and, for a small text
 * file, `text`: its text, so the model reads it in the message (`truncated` when only its start fits). A sender's own
 * `uri` and `text` are never kept.
 *
 * A picture may carry marks (`markup`, drawn with the app's markup component) and `marked`: the same picture with the
 * marks drawn in, made by the app. The hub keeps both beside the picture (`markupUri`: the marks as a JSON resource,
 * which `images/edit` takes as its `markup`; `markedUri`: the marked copy) and the model reads a `<markup>` block
 * under the file's tag with the numbered notes. A sender's own `markupUri` and `markedUri` are never kept.
 */
const FilePart = z.object({
  type: z.literal('file'), ref: ContentRef, name: z.string(),
  uri: ResourceUri.optional(), text: z.string().optional(), truncated: z.boolean().optional(),
  markup: Markup.optional(), marked: ContentRef.optional(), markupUri: ResourceUri.optional(), markedUri: ResourceUri.optional(),
});
/**
 * Answers to an input form: the model reads them as `<input-answer>` tags (`text` is what it reads, written
 * by the web from the form's labels and values); the chat hides the part. `run` is the `input/*` run that asked.
 */
const InputAnswerPart = z.object({ type: z.literal('input-answer'), run: RunId, title: z.string(), value: Json, text: z.string() });

/** The tag the model reads input answers in. */
export const INPUT_ANSWER_TAG = 'input-answer';

/**
 * What the suggestions chooser loaded for a user message (its action `load`, `SuggestDecision`): the fns that joined
 * the session's tools when it was sent, and the context brought into the message as its text (snapshotted then, with
 * its imports, and the fns it brings, which joined the tools too). `by`: who picked them; each item's `why` is the
 * chooser's reason. The model reads it as `<loaded_for_you>`; the chat hides the part and shows the items as loaded
 * suggestions. Undoing the turn takes the fns out of the tools again.
 *
 * `by: 'recall'` is the hub's own memory recall (`chat/enrich.ts`): the person's memories whose meaning is
 * closest to the message, at or over `FNLOOM_RECALL_THRESHOLD`, brought in as their text (no fns), each once a chat,
 * whatever picks suggestions. A memory is not otherwise in front of the model in a new chat.
 */
export const LoadedForYouPart = z.object({
  type: z.literal('loaded-for-you'),
  by: z.enum(['decision', 'llm', 'recall']),
  toolset: ChatModeType.optional(),
  fns: z.array(z.object({ fn: QualifiedName, label: z.string(), why: z.string().optional(), broughtBy: QualifiedName.optional() })),
  context: z.array(z.object({ context: QualifiedName, title: z.string().optional(), why: z.string().optional(), text: z.string(), fns: z.array(QualifiedName).optional() })),
});
export type LoadedForYouPart = z.infer<typeof LoadedForYouPart>;

/** What the hub tells the model with a message, by kind (`ToldPart`). */
export const TOLD_KINDS = ['instructions', 'settings', 'citations', 'brief'] as const;
export const ToldKind = z.enum(TOLD_KINDS);
export type ToldKind = z.infer<typeof ToldKind>;

/** Something the hub told the model with a message (see `MessagePart`). */
export const ToldPart = z.object({ type: z.literal('told'), kind: ToldKind, title: z.string(), text: z.string() });
export type ToldPart = z.infer<typeof ToldPart>;

/**
 * One chat setting the person changed (a `settings-change` note): which (`chat-settings.ts`'s key), in words, and its
 * value before and after in words (absent: the agent's own, or nothing).
 */
export const SettingChange = z.object({ setting: z.string().max(40), label: z.string(), from: z.string().optional(), to: z.string().optional() });
export type SettingChange = z.infer<typeof SettingChange>;

/** A piece of a message. */
export const MessagePart = z.discriminatedUnion('type', [
  TextPart,
  /** An assistant's reasoning before its answer, kept as it streamed. Shown collapsed; the LLM never reads it back. */
  z.object({ type: z.literal('reasoning'), text: z.string() }),
  MentionPart,
  CommandPart,
  z.object({ type: z.literal('invocation'), run: RunId, fn: QualifiedName }),
  /**
   * A fn call the assistant made, in the place it made it among its reasoning and text, so a message keeps
   * the order the model produced them in.
   */
  z.object({ type: z.literal('call'), run: RunId, fn: QualifiedName }),
  FilePart,
  InputAnswerPart,
  /** What the hub added by itself. Shown dimmed; the LLM sees it tagged. */
  z.object({ type: z.literal('extra'), extra: ExtraKind, blocks: z.array(HookBlock) }),
  /** What a system's hook added. Shown dimmed; the LLM sees it tagged. */
  z.object({ type: z.literal('hook'), hook: QualifiedName, blocks: z.array(HookBlock) }),
  /**
   * `run`: the run that attached it (its call row and this card open and close together); `instance`: the instance of
   * the system that ran it, so the chat draws it with that instance's build.
   */
  z.object({ type: z.literal('attachment'), attachment: QualifiedName, data: Json, title: z.string(), run: RunId.optional(), instance: InstanceName.optional() }),
  z.object({ type: z.literal('link'), link: Link }),
  /** The systems that went on or off since the model was last told. The chat hides it; the LLM reads it before the message. */
  z.object({ type: z.literal('systems-changed'), on: z.array(SystemChange), off: z.array(SystemChange), instances: z.array(SystemInstancesChange).optional() }),
  /** On an undo note of an A/B compared turn: what its variants did that the undo left as it is, by variant. */
  z.object({ type: z.literal('kept-effects'), variants: z.array(KeptVariant) }),
  LoadedForYouPart,
  /**
   * Something the hub told the model with this message that the person didn't write (`told.ts`): the chat's
   * instructions, the settings the person changed, citations going on or off, a subagent's brief. `text` is exactly
   * what the model read; the chat lists it under the message's "+N hidden".
   */
  ToldPart,
  /** On a note: the chat settings the person changed (a "Changed system prompt" line in the chat that opens to show old → new). */
  z.object({ type: z.literal('settings-change'), by: ActorId, changes: z.array(SettingChange) }),
]);
export type MessagePart = z.infer<typeof MessagePart>;

/** The parts the chat hides (they still go to the model): what the hub or a hook added, a form's answers, and system changes. */
export const HIDDEN_PART_TYPES = ['extra', 'hook', 'input-answer', 'systems-changed', 'loaded-for-you', 'told'] as const satisfies readonly MessagePart['type'][];
const HIDDEN_PARTS: ReadonlySet<string> = new Set(HIDDEN_PART_TYPES);

/** Whether the chat hides a part (it shows in debug mode only). */
export function isHiddenPart(part: Pick<MessagePart, 'type'>): boolean {
  return HIDDEN_PARTS.has(part.type);
}

/** The parts a person can send (the rest are added by the hub and by fns). A mention's text is written by the hub. */
export const OutgoingPart = z.discriminatedUnion('type', [TextPart, MentionPart.omit({ text: true }), CommandPart, FilePart, InputAnswerPart]);
export type OutgoingPart = z.infer<typeof OutgoingPart>;

/** A message's role. `note`: something the hub says (a turn was undone, a system went away). */
export const MessageRole = z.enum(['user', 'assistant', 'note']);
export type MessageRole = z.infer<typeof MessageRole>;

/**
 * A message the person held until runs of the chat ended ("Wait for these" above the composer): the runs it waits on,
 * and where it is. `waiting`: the hub holds it, and no model is called for it, until every run has ended (or the
 * person says send now); `sent`: it went to the agent; `cancelled`: the person called it off, so the AI never read it.
 */
export const MessageHold = z.object({
  runs: z.array(RunId),
  state: z.enum(['waiting', 'sent', 'cancelled']),
  /** When it stopped waiting (sent or cancelled). */
  at: Timestamp.optional(),
});
export type MessageHold = z.infer<typeof MessageHold>;

/** What can be done with a held message: send it now without waiting, or call it off. */
export const HoldAction = z.enum(['now', 'cancel']);
export type HoldAction = z.infer<typeof HoldAction>;

/** A message in a session. */
export const ChatMessage = z.object({
  id: MessageId,
  session: SessionId,
  turn: TurnId,
  author: ActorId,
  role: MessageRole,
  parts: z.array(MessagePart),
  runs: z.array(RunId),
  status: z.enum(['streaming', 'done', 'failed']),
  /** The message this replies to. */
  replyTo: MessageId.optional(),
  /** Addressed to every agent in the session. */
  replyAll: z.boolean(),
  /** The agents the hub woke for this message. */
  answerers: z.array(ActorId),
  /** User messages: the fns and context suggested for it, and those left out with their reasons. */
  suggestions: SuggestionRecord.optional(),
  /** User messages: A/B compare, answered by variants of the chat's settings (its turn's `compare`) instead of the chat's agents. */
  compared: z.literal(true).optional(),
  /**
   * Assistant messages: the model call behind it read no prompt cache although an earlier call of the session
   * did, in full-history mode with a model that caches; the chat draws a wavy rule above it with `at`.
   */
  cacheMiss: z.object({ call: ModelCallId, at: Timestamp }).optional(),
  /**
   * Assistant messages answered with citations on: their cites in order (empty when the answer cited nothing, which the
   * chat says). Parsed once when the message settles; the text keeps a marker in each cite's place (`citeMarker`).
   */
  citations: z.array(Citation).optional(),
  /**
   * User messages whose answer takes over from earlier ones: the earlier messages still unanswered when it was sent
   * (oldest first). The agent is told to answer each of them too, by name; the chat shows them on the answer.
   */
  covers: z.array(MessageId).optional(),
  /**
   * An answer a newer message took over before it finished: it keeps what it had (its reasoning, calls and any text),
   * with no closing note, and the conversation carries on in the newer message's answer. Its calls go on (in the
   * background) and their cards stay where they are.
   */
  takenOver: z.literal(true).optional(),
  /**
   * A message sent while its chat's agent was answering: it joined that turn (its `turn`), and the agent reads it at
   * its next step and answers it in the same turn, so it is answered when that turn's answer is.
   */
  joined: z.literal(true).optional(),
  /** A user message held until runs of the chat ended (`MessageHold`). */
  hold: MessageHold.optional(),
  /**
   * A user message another chat's agent sent here (`hub/chat_send`), not the person: who sent it. The chat shows it as
   * one collapsed row ("Received message from …"); the model reads it in `<received_message>` (`receivedMessageXml`).
   */
  received: ReceivedFrom.optional(),
  /**
   * A user message the person sent from a notice (`hub/notify_me`): a button they pressed, or their reply. The chat
   * marks it "via notification: …"; the model reads it in `<via_notification>` (`notifiedMessageXml`).
   */
  notified: NotifiedVia.optional(),
  createdAt: Timestamp,
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/** What a person can do to the work running in a session: pause it, resume what was paused, or cancel it. */
export const SessionControlAction = z.enum(['pause', 'resume', 'cancel']);
export type SessionControlAction = z.infer<typeof SessionControlAction>;

/** A running (or paused) run and what can be done to it now. */
export const ControllableRun = z.object({ run: RunId, fn: QualifiedName, status: RunStatus, pause: z.boolean(), resume: z.boolean(), cancel: z.boolean() });
export type ControllableRun = z.infer<typeof ControllableRun>;

/** What the session's controls can do, given what's running. */
export const SessionControls = z.object({
  pause: z.boolean(),
  cancel: z.boolean(),
  /** Runs that won't stop on cancel. */
  uncancellable: z.array(RunId),
  undoLastTurn: z.boolean(),
  /**
   * Whether the last turn can carry on where it stopped (Continue): its agent hit its step limit or was cancelled.
   * Absent reads as no.
   */
  continueLastTurn: z.boolean().optional(),
  /** The limit the last turn stopped at, when a limit stopped it (`limits.ts`): the chat offers to change it and carry on. */
  lastLimit: LimitHit.optional(),
  /** Each run of the session a person can control, so the chat can stop, pause or resume one, some or all. */
  runs: z.array(ControllableRun).optional(),
});
export type SessionControls = z.infer<typeof SessionControls>;

/** Whether a user is looking at a session. */
export const Presence = z.object({ session: SessionId, user: ActorId, focused: z.boolean(), typing: z.boolean(), lastActiveAt: Timestamp });
export type Presence = z.infer<typeof Presence>;

/** What the chat UI may show right now, from what is configured and connected. */
export const ChatCapabilities = z.object({
  voiceInput: z.boolean(),
  voiceOutput: z.boolean(),
  /**
   * How voice input is heard: the browser's speech recognition, or a recording sent to the dictation model. Absent while
   * `voiceInput` is false. For the model engine, `streaming` says how the model's text comes back: `live` and `text`
   * stream the recording to the hub as it is made (`dictate`; `live` shows the text while the person speaks), `none`
   * (or absent) uploads the clip when it ends (`transcribe`).
   */
  dictation: z.object({ engine: z.enum(DICTATION_ENGINES), language: z.string().optional(), streaming: TranscriptionStreaming.optional() }).optional(),
  uploads: z.boolean(),
  /** Whether the hub's text searches match by meaning too (an embedder is up); by words alone when false. */
  meaning: z.boolean(),
  /** `of` is the named type of the things a provider points at, whose methods its hover card offers. */
  mentions: z.array(z.object({ provider: QualifiedName, title: z.string(), of: QualifiedName.optional() })),
  /**
   * The `/commands` a person can see. `unavailable` is why one can't run now (its system is offline or left out of the
   * session): the composer shows it greyed out with that reason instead of offering it.
   */
  commands: z.array(z.object({ name: z.string(), context: QualifiedName, args: z.array(CommandArg), description: z.string(), unavailable: z.string().optional() })),
  /** Agent fns (of the hub's `llm` kind) that can answer in a chat, for the agent picker. */
  agents: z.array(z.object({ fn: QualifiedName, description: z.string() })),
  /**
   * How each fn's finished runs look in the chat, for the fns that don't keep their card (`message` or `hidden`, by
   * qualified name). A fn not listed keeps its card.
   */
  display: z.record(z.string(), Display),
  /**
   * The fns whose runs always show as their own card, never folded into a group or the Dense line (`FnDecl.ungrouped`,
   * or their kind's), by qualified name.
   */
  ungrouped: z.array(z.string()).optional(),
  /** Fns a user may run with `!`. */
  invocations: z.array(z.object({ fn: QualifiedName, description: z.string(), args: GinTypeDef })),
  /**
   * Methods of named types a person may run on a value, from its mention's hover card. `fn` is the method's fn
   * (`fs/Entry.reveal`), whose args are the value as `self` plus the method's own.
   */
  methods: z.array(z.object({ type: QualifiedName, method: z.string(), fn: QualifiedName, description: z.string(), args: GinTypeDef })),
  /**
   * Systems' client builds to load. An entry with `instances` is an older approved build those instances keep: what
   * they made (an attachment) is drawn by it. The entry without is the system's own.
   */
  clients: z.array(z.object({ system: SystemName, url: z.string(), hash: z.string(), instances: z.array(InstanceName).optional() })),
  /**
   * The systems the person sees here. `held` is true while the system waits for an admin's review (installed and not
   * yet live, or changes pending): the chat's "waiting for review" banners on earlier turns go once it is false.
   */
  systems: z.array(z.object({
    name: SystemName, status: SystemStatus, enabled: z.boolean(), held: z.boolean().optional(),
    /**
     * What a held system waits on: `install:<manifest hash>` or `pending:<change hash>`. A banner the person dismissed
     * stays down while it waits on the same one, and shows again for a new one.
     */
    heldKey: z.string().max(200).optional(),
    /**
     * A fleet's instances (a system with more than one), each with its description, roots, whether it is connected and
     * whether this chat uses it (`Session.instances`): the chat's settings list them under the system's switch.
     */
    instances: z.array(ChatInstance).optional(),
  })),
  /** The chat models the hub can call (no embedding or rerank models), with their prices, context and abilities, for the model picker. */
  models: z.array(ModelInfo),
});
export type ChatCapabilities = z.infer<typeof ChatCapabilities>;
