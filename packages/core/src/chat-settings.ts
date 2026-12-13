/**
 * Chat settings as one list (`CHAT_SETTINGS`): every setting the chat settings panel shows, its section, and what an
 * admin can do with it. One generic mechanism, the chat settings policy (`ChatSettingsPolicy`, the hub option
 * `chatSettingsPolicy`, Admin › Chat settings), says for each setting, for everyone or per person or group:
 *
 * - `default`: the value a new chat (or, for the person's own view settings, a person who never chose) starts with;
 * - `lock`: it shows in chat settings but can't be changed ("Set by your admin"); the hub refuses a change by API, and
 *   a chat's turns use the locked value whatever the chat holds (`lockedSession`, `lockedChat`, `lockedNotify`, and
 *   the hub's limits for priority), so a chat made before the lock runs by it too;
 * - `hide`: it isn't shown in chat settings (its default and lock still apply).
 *
 * A person's rule for a setting is the everyone rule, then each rule for a group they are in (in the policy's order),
 * then their own, each later one replacing the fields it sets (`resolveChatPolicy`). The panel reads the person's
 * resolved rules (`ChatPolicyView`) and draws each setting by them, with no code per setting.
 *
 * Also here: the Detail levels (how much of an answer's work the chat shows) and how the older "Hide reasoning" and
 * "Group fn calls" map onto them.
 */
import { z } from 'zod';
import { ModelChoice } from './llm.ts';
import { ChatModeConfig, ChatFnMode, ContextorConfig, fnModeLabel } from './modes.ts';
import { QualifiedName, type ActorId } from './primitives.ts';
import { CHAT_SETTING_KEYS, type ChatPolicyView, type ChatSettingKey, type ChatSettingRules, type ChatSettingsPolicy, type ChatSettingState } from './chat-policy.ts';
import { ReasoningEffortChoice, ReasoningKeep, type ChatReasoning } from './reasoning.ts';
import { ChatDetail, DiffShow } from './records/chat-view.ts';
import type { Session, SettingChange } from './records/chat.ts';

/** What a person hears about a chat (`records/chat.ts`'s `NotifyChoice`; spelled here, as that file reads this one). */
const NotifyValue = z.enum(['all', 'replies', 'none']);

// ─── Detail ───────────────────────────────────────────────────────────────────

/** The Detail a person starts with: calls grouped, reasoning shown (what "Group fn calls" on and reasoning shown were). */
export const DEFAULT_CHAT_DETAIL: ChatDetail = 'grouped-reasoning';

/** Each Detail level in words, most detail first. */
export const CHAT_DETAIL_WORDS = {
  'detailed-reasoning': { label: 'Detailed with reasoning', short: 'Detailed + reasoning', about: 'Every fn call has its own row, and the model’s reasoning shows where it happened.' },
  detailed: { label: 'Detailed', short: 'Detailed', about: 'Every fn call has its own row; the reasoning is left out.' },
  'grouped-reasoning': { label: 'Grouped with reasoning', short: 'Grouped + reasoning', about: 'Fn calls in a row fold into one section you can open, with the reasoning between them.' },
  grouped: { label: 'Grouped', short: 'Grouped', about: 'Fn calls in a row fold into one section; the reasoning is left out.' },
  dense: { label: 'Dense', short: 'Dense', about: 'Each answer is one line saying what was done, then its words. Tap the line to see the work.' },
} as const satisfies Record<ChatDetail, { label: string; short: string; about: string }>;

/** How a Detail level draws an answer: calls grouped, reasoning shown, and whether it is the one-line dense view. */
export interface DetailShape {
  readonly grouped: boolean;
  readonly reasoning: boolean;
  readonly dense: boolean;
}

/** A Detail level's shape. Dense's opened view is Grouped with reasoning. */
export function detailShape(detail: ChatDetail): DetailShape {
  switch (detail) {
    case 'detailed-reasoning': return { grouped: false, reasoning: true, dense: false };
    case 'detailed': return { grouped: false, reasoning: false, dense: false };
    case 'grouped-reasoning': return { grouped: true, reasoning: true, dense: false };
    case 'grouped': return { grouped: true, reasoning: false, dense: false };
    case 'dense': return { grouped: true, reasoning: true, dense: true };
  }
}

/**
 * The Detail level nearest what a person chose before there was one: "Hide reasoning" (theirs, on the hub) and
 * "Group fn calls" (per device, on unless turned off). Each of the four pairs is one level exactly.
 */
export function detailFrom(old: { readonly hideReasoning?: boolean | undefined; readonly groupRuns?: boolean | undefined }): ChatDetail {
  const grouped = old.groupRuns ?? true;
  const hide = old.hideReasoning ?? false;
  if (grouped) return hide ? 'grouped' : 'grouped-reasoning';
  return hide ? 'detailed' : 'detailed-reasoning';
}

// ─── The settings ─────────────────────────────────────────────────────────────

/** The chat settings panel's sections, in order. */
export const CHAT_SETTING_SECTIONS = ['look', 'model', 'agent', 'systems', 'limits', 'compaction', 'sharing'] as const;
export const ChatSettingSection = z.enum(CHAT_SETTING_SECTIONS);
export type ChatSettingSection = z.infer<typeof ChatSettingSection>;

/** Each section's heading, and the one line under it while it is closed. */
export const CHAT_SECTION_WORDS = {
  look: { label: 'Look & detail', about: 'How answers show: detail, reasoning, diffs.' },
  model: { label: 'Model & reasoning', about: 'Which model answers and how hard it thinks.' },
  agent: { label: 'Agent & instructions', about: 'Who answers, its mode, instructions and context.' },
  systems: { label: 'Systems & instances', about: 'Which systems this chat uses.' },
  limits: { label: 'Limits & cost', about: 'Priority and what this chat has spent.' },
  compaction: { label: 'Compaction', about: 'Summarizing the chat as it nears the model’s window.' },
  sharing: { label: 'Sharing', about: 'Who is in the chat and what you hear about.' },
} as const satisfies Record<ChatSettingSection, { label: string; about: string }>;

/** The sections open when a person has never opened or closed one. */
export const DEFAULT_OPEN_SECTIONS: readonly ChatSettingSection[] = ['look', 'model', 'agent'];



/**
 * One chat setting: its words and section, where it is kept (`chat`: on the chat, the owner's; `person`: the person's
 * own view, on all their chats; `view`: shown only, nothing to change), what an admin's default is (`value`; none: no
 * default for it), and whether the chat settings panel draws it (`inPanel`: the fn mode is set from the composer).
 */
export interface ChatSettingInfo {
  readonly key: ChatSettingKey;
  readonly label: string;
  readonly section: ChatSettingSection;
  readonly about: string;
  readonly kept: 'chat' | 'person' | 'view';
  readonly value?: z.ZodType;
  readonly inPanel: boolean;
}

/** The settings, in the order the panel and the admin page list them. */
export const CHAT_SETTINGS: readonly ChatSettingInfo[] = [
  { key: 'detail', label: 'Detail', section: 'look', about: 'How much of an answer’s work shows, and whether reasoning does.', kept: 'person', value: ChatDetail, inPanel: true },
  { key: 'diffs', label: 'Show diffs', section: 'look', about: 'How a file’s changes start.', kept: 'person', value: DiffShow, inPanel: true },
  { key: 'model', label: 'Model', section: 'model', about: 'The model the agent answers with.', kept: 'chat', value: ModelChoice, inPanel: true },
  { key: 'reasoningEffort', label: 'Reasoning effort', section: 'model', about: 'How hard the model thinks before it answers, for models that reason.', kept: 'chat', value: ReasoningEffortChoice, inPanel: true },
  { key: 'reasoningKeep', label: 'Keep reasoning between turns', section: 'model', about: 'Whether earlier turns’ reasoning goes back to the model, where its provider supports it.', kept: 'chat', value: ReasoningKeep, inPanel: true },
  { key: 'agent', label: 'Agent', section: 'agent', about: 'Who answers in the chat.', kept: 'chat', value: QualifiedName, inPanel: true },
  { key: 'mode', label: 'Chat mode', section: 'agent', about: 'How the agent is given its fns.', kept: 'chat', value: ChatModeConfig, inPanel: true },
  { key: 'fnMode', label: 'Fn mode', section: 'agent', about: 'How far the agent may go with fns (set from the composer).', kept: 'chat', value: ChatFnMode, inPanel: false },
  { key: 'instructions', label: 'Instructions', section: 'agent', about: 'The chat’s own instructions, sent with the person’s message.', kept: 'chat', value: z.string().max(20_000), inPanel: true },
  { key: 'contextor', label: 'Context', section: 'agent', about: 'How the conversation and context are put together for the model.', kept: 'chat', value: ContextorConfig, inPanel: true },
  { key: 'citations', label: 'Use citations', section: 'agent', about: 'The agent cites the tool results its claims come from.', kept: 'chat', value: z.boolean(), inPanel: true },
  { key: 'systems', label: 'Systems', section: 'systems', about: 'Which systems and instances the chat uses.', kept: 'chat', inPanel: true },
  { key: 'priority', label: 'Priority', section: 'limits', about: 'How urgent the chat’s turns are on a busy hub.', kept: 'chat', inPanel: true },
  { key: 'cost', label: 'Cost', section: 'limits', about: 'What the chat has spent.', kept: 'view', inPanel: true },
  { key: 'compaction', label: 'Compaction', section: 'compaction', about: 'When and how the chat is summarized (admins set defaults under Settings › Hub).', kept: 'chat', inPanel: true },
  { key: 'notify', label: 'Notify me about', section: 'sharing', about: 'Which messages you hear about.', kept: 'person', value: NotifyValue, inPanel: true },
  { key: 'people', label: 'People', section: 'sharing', about: 'Who is in the chat.', kept: 'view', inPanel: true },
];

/** A setting's entry. */
export function chatSetting(key: ChatSettingKey): ChatSettingInfo {
  const info = CHAT_SETTINGS.find((one) => one.key === key);
  if (info === undefined) throw new Error(`no chat setting ${key}`);
  return info;
}

/** Whether an admin can lock a setting: anything a person can change (not the views). */
export function lockable(key: ChatSettingKey): boolean {
  return chatSetting(key).kept !== 'view';
}

// ─── The policy ───────────────────────────────────────────────────────────────



/** What a setting with no rule is: no default, open, shown. */
export const OPEN_SETTING: ChatSettingState = { locked: false, hidden: false };

/** What the panel says under a locked setting. */
export const LOCKED_NOTE = 'Set by your admin';

/**
 * A person's rules: everyone's, then their groups' in the policy's order, then their own; each later rule replaces
 * the fields it sets. A locked setting can't be unlocked by a later rule's `lock: false` unless it says so.
 */
export function resolveChatPolicy(policy: ChatSettingsPolicy, who: { readonly id: ActorId; readonly groups?: ReadonlySet<ActorId> | undefined }): ChatPolicyView {
  const layers: ChatSettingRules[] = [
    policy.everyone,
    ...policy.actors.filter((one) => one.actor !== who.id && (who.groups?.has(one.actor) ?? false)).map((one) => one.rules),
    ...policy.actors.filter((one) => one.actor === who.id).map((one) => one.rules),
  ];
  const settings: Partial<Record<ChatSettingKey, ChatSettingState>> = {};
  for (const key of CHAT_SETTING_KEYS) {
    let state: ChatSettingState | undefined;
    for (const layer of layers) {
      const rule = layer[key];
      if (rule === undefined) continue;
      const now = state ?? OPEN_SETTING;
      state = {
        ...(rule.default !== undefined ? { default: rule.default } : now.default === undefined ? {} : { default: now.default }),
        locked: rule.lock ?? now.locked, hidden: rule.hide ?? now.hidden,
      };
    }
    if (state !== undefined && (state.locked || state.hidden || state.default !== undefined)) settings[key] = state;
  }
  return { settings };
}

/** A setting's state for a person (open when the policy says nothing). */
export function settingState(view: ChatPolicyView | undefined, key: ChatSettingKey): ChatSettingState {
  return view?.settings[key] ?? OPEN_SETTING;
}

/**
 * What is wrong with a policy, in words (empty when nothing): a default for a setting that takes none or doesn't fit
 * it, a lock on a view, the same person or group twice.
 */
export function policyProblems(policy: ChatSettingsPolicy): string[] {
  const problems: string[] = [];
  const check = (rules: ChatSettingRules, where: string): void => {
    for (const key of CHAT_SETTING_KEYS) {
      const rule = rules[key];
      if (rule === undefined) continue;
      const info = chatSetting(key);
      if (rule.default !== undefined) {
        if (info.value === undefined) problems.push(`${info.label} (${where}) takes no default.`);
        else if (!info.value.safeParse(rule.default).success) problems.push(`${info.label} (${where}): that default isn’t a value it takes.`);
      }
      if (rule.lock === true && !lockable(key)) problems.push(`${info.label} (${where}) only shows something: there is nothing to lock.`);
    }
  };
  check(policy.everyone, 'everyone');
  const seen = new Set<string>();
  for (const one of policy.actors) {
    if (seen.has(one.actor)) problems.push(`${one.actor} has two sets of rules.`);
    seen.add(one.actor);
    check(one.rules, one.actor);
  }
  return problems;
}

/** An admin's default for a setting as its type (`schema`), or undefined when it has none or it no longer fits. */
export function settingDefault<T>(view: ChatPolicyView | undefined, key: ChatSettingKey, schema: z.ZodType<T>): T | undefined {
  const value = view?.settings[key]?.default;
  if (value === undefined) return undefined;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// ─── Chats ────────────────────────────────────────────────────────────────────

/** The chat-kept settings a patch of a chat (`SessionPatch`) can change, as the patch names them. */
export interface ChatSettingsPatch {
  readonly agent?: QualifiedName | undefined;
  readonly model?: ModelChoice | null | undefined;
  readonly mode?: ChatModeConfig | null | undefined;
  readonly contextor?: ContextorConfig | null | undefined;
  readonly fnMode?: ChatFnMode | null | undefined;
  readonly instructions?: string | null | undefined;
  readonly citations?: boolean | undefined;
  readonly reasoning?: ChatReasoning | null | undefined;
  readonly systems?: Session['systems'] | undefined;
  readonly instances?: unknown;
  readonly priority?: unknown;
  readonly notify?: unknown;
  readonly compactionSettings?: unknown;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The settings a patch changes on a chat as it is (a field set to what it already holds changes nothing). Priority and
 * notify are not on the chat row, so naming them counts as a change.
 */
export function changedSettings(session: Pick<Session, 'agent' | 'model' | 'mode' | 'contextor' | 'fnMode' | 'instructions' | 'citations' | 'reasoning' | 'systems' | 'instances' | 'compactionSettings'>, patch: ChatSettingsPatch): ChatSettingKey[] {
  const keys: ChatSettingKey[] = [];
  if (patch.agent !== undefined && patch.agent !== session.agent) keys.push('agent');
  if (patch.model !== undefined && !same(patch.model, session.model)) keys.push('model');
  if (patch.mode !== undefined && !same(patch.mode, session.mode)) keys.push('mode');
  if (patch.contextor !== undefined && !same(patch.contextor, session.contextor)) keys.push('contextor');
  if (patch.fnMode !== undefined && !same(patch.fnMode, session.fnMode)) keys.push('fnMode');
  if (patch.instructions !== undefined && (patch.instructions ?? '') !== (session.instructions ?? '')) keys.push('instructions');
  if (patch.citations !== undefined && patch.citations !== (session.citations === true)) keys.push('citations');
  if (patch.reasoning !== undefined) {
    if (!same(patch.reasoning?.effort, session.reasoning?.effort)) keys.push('reasoningEffort');
    if (!same(patch.reasoning?.keep, session.reasoning?.keep)) keys.push('reasoningKeep');
  }
  if ((patch.systems !== undefined && !same(patch.systems, session.systems)) || patch.instances !== undefined) keys.push('systems');
  if (patch.compactionSettings !== undefined && !same(patch.compactionSettings, session.compactionSettings)) keys.push('compaction');
  if (patch.priority !== undefined) keys.push('priority');
  if (patch.notify !== undefined) keys.push('notify');
  return keys;
}

/** The locked settings among some, for a person. */
export function lockedAmong(view: ChatPolicyView, keys: readonly ChatSettingKey[]): ChatSettingKey[] {
  return keys.filter((key) => view.settings[key]?.locked === true);
}

/** Why a change was refused: the locked settings it tried to change. */
export function lockedText(keys: readonly ChatSettingKey[]): string {
  const names = keys.map((key) => chatSetting(key).label);
  return `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} set by your admin and can't be changed.`;
}

/** The chat-kept settings an admin can lock or give a default that a chat's turns read. */
export type LockedFields = Pick<Session, 'model' | 'mode' | 'contextor' | 'fnMode' | 'instructions' | 'citations' | 'reasoning'>;

/** A reasoning pair, or none when both are unset. */
function reasoningOf(effort: ChatReasoning['effort'], keep: ChatReasoning['keep']): { reasoning?: ChatReasoning } {
  return effort === undefined && keep === undefined ? {} : { reasoning: { ...(effort === undefined ? {} : { effort }), ...(keep === undefined ? {} : { keep }) } };
}

/**
 * A chat as its turns use it under its owner's rules: each locked setting is the admin's default, or, with no
 * default, what the agent fn chooses (the chat's own value doesn't count). Settings not locked are the chat's.
 */
export function lockedSession<S extends LockedFields>(session: S, view: ChatPolicyView): Omit<S, keyof LockedFields> & LockedFields {
  const locked = (key: ChatSettingKey): boolean => view.settings[key]?.locked === true;
  const pick = <T>(key: ChatSettingKey, schema: z.ZodType<T>, own: T | undefined): T | undefined => (locked(key) ? settingDefault(view, key, schema) : own);
  const { model: ownModel, mode: ownMode, contextor: ownContextor, fnMode: ownFnMode, instructions: ownInstructions, citations: ownCitations, reasoning, ...rest } = session;
  const model = pick('model', ModelChoice, ownModel);
  const mode = pick('mode', ChatModeConfig, ownMode);
  const contextor = pick('contextor', ContextorConfig, ownContextor);
  const fnMode = pick('fnMode', ChatFnMode, ownFnMode);
  const instructions = pick('instructions', z.string(), ownInstructions);
  const citations = pick('citations', z.boolean(), ownCitations);
  return {
    ...rest, ...(model === undefined ? {} : { model }), ...(mode === undefined ? {} : { mode }), ...(contextor === undefined ? {} : { contextor }),
    ...(fnMode === undefined ? {} : { fnMode }), ...(instructions === undefined ? {} : { instructions }), ...(citations === undefined ? {} : { citations }),
    ...reasoningOf(pick('reasoningEffort', ReasoningEffortChoice, reasoning?.effort), pick('reasoningKeep', ReasoningKeep, reasoning?.keep)),
  };
}

/**
 * A whole chat as its turns run it under its owner's rules: `lockedSession`, and the chat-kept settings that take no
 * admin default. Locked systems are every system (what a new chat starts with; the chat's own list doesn't count;
 * the instances chosen for a system stay, as they are the person's answers to the agent's asks). Locked compaction
 * leaves out the chat's own compaction settings (its owner's, the admin's and the hub's still apply). Priority is
 * applied where a turn's limits are resolved, and notify per person (`lockedNotify`), as each person has their own.
 */
export function lockedChat(session: Session, view: ChatPolicyView): Session {
  const locked = (key: ChatSettingKey): boolean => view.settings[key]?.locked === true;
  const { compactionSettings, ...rest } = lockedSession(session, view);
  return {
    ...rest,
    systems: locked('systems') ? 'all' : rest.systems,
    ...(compactionSettings === undefined || locked('compaction') ? {} : { compactionSettings }),
  };
}

/** What a person hears about a chat under their own rules: locked, the admin's default, or everything (a new chat's). */
export function lockedNotify(own: z.infer<typeof NotifyValue>, view: ChatPolicyView): z.infer<typeof NotifyValue> {
  return view.settings.notify?.locked === true ? settingDefault(view, 'notify', NotifyValue) ?? 'all' : own;
}

/** What a new chat starts with from a person's rules: each chat-kept setting with an admin default. */
export interface ChatDefaults {
  readonly agent?: QualifiedName;
  readonly model?: ModelChoice;
  readonly mode?: ChatModeConfig;
  readonly contextor?: ContextorConfig;
  readonly fnMode?: ChatFnMode;
  readonly instructions?: string;
  readonly citations?: boolean;
  readonly reasoning?: ChatReasoning;
  readonly notify?: z.infer<typeof NotifyValue>;
}

/** The settings a new chat starts with from a person's rules (the agent and notify are set by who makes it). */
export function chatDefaults(view: ChatPolicyView): ChatDefaults {
  const agent = settingDefault(view, 'agent', QualifiedName);
  const model = settingDefault(view, 'model', ModelChoice);
  const mode = settingDefault(view, 'mode', ChatModeConfig);
  const contextor = settingDefault(view, 'contextor', ContextorConfig);
  const fnMode = settingDefault(view, 'fnMode', ChatFnMode);
  const instructions = settingDefault(view, 'instructions', z.string());
  const citations = settingDefault(view, 'citations', z.boolean());
  const notify = settingDefault(view, 'notify', NotifyValue);
  return {
    ...(agent === undefined ? {} : { agent }), ...(model === undefined ? {} : { model }), ...(mode === undefined ? {} : { mode }), ...(contextor === undefined ? {} : { contextor }),
    ...(fnMode === undefined ? {} : { fnMode }), ...(instructions === undefined ? {} : { instructions }), ...(citations === undefined ? {} : { citations }),
    ...(notify === undefined ? {} : { notify }),
    ...reasoningOf(settingDefault(view, 'reasoningEffort', ReasoningEffortChoice), settingDefault(view, 'reasoningKeep', ReasoningKeep)),
  };
}

// ─── Change lines ─────────────────────────────────────────────────────────────

/**
 * The settings whose explicit change by the person gets a line in the chat and is told to the model with their next
 * message: those that change what the model gets. Look, notify, priority, compaction and sharing don't.
 */
export const TOLD_SETTINGS: ReadonlySet<ChatSettingKey> = new Set(['agent', 'model', 'reasoningEffort', 'reasoningKeep', 'mode', 'fnMode', 'instructions', 'contextor', 'citations', 'systems']);

/** A change in words: an older fn mode line kept the mode's id ("full"), read now as its label ("Full access"). */
function readable(change: SettingChange): SettingChange {
  if (change.setting !== 'fnMode') return change;
  return { ...change, ...(change.from === undefined ? {} : { from: fnModeLabel(change.from) }), ...(change.to === undefined ? {} : { to: fnModeLabel(change.to) }) };
}

/** A change line's words: "Changed system prompt", "Switched model to X", "Changed fn mode to Full access". */
export function changeLine(changes: readonly SettingChange[]): string {
  if (changes.length === 1) {
    const only = changes[0] === undefined ? undefined : readable(changes[0]);
    if (only === undefined) return '';
    if (only.setting === 'instructions') return only.to === undefined ? 'Removed the chat’s instructions' : only.from === undefined ? 'Set the chat’s instructions' : 'Changed the chat’s instructions';
    if (only.setting === 'citations') return only.to === 'On' ? 'Turned citations on' : 'Turned citations off';
    if (only.setting === 'model') return only.to === undefined ? 'Switched back to the agent’s model' : `Switched model to ${only.to}`;
    return only.to === undefined ? `Set ${only.label.toLowerCase()} back to the agent’s` : `Changed ${only.label.toLowerCase()} to ${only.to}`;
  }
  const labels = changes.map((change) => change.label.toLowerCase());
  return `Changed ${labels.slice(0, -1).join(', ')} and ${labels.at(-1) ?? ''}`;
}

/** The words for a chat's model choice: its model, its category, or automatic. */
export function modelChoiceText(choice: ModelChoice | undefined): string | undefined {
  if (choice === undefined) return undefined;
  if ('model' in choice) return choice.model;
  if ('category' in choice) return `the ${choice.category} category`;
  return 'automatic choice';
}

const MODE_TEXT: Record<string, string> = { tools: 'Strict tools', static: 'Static toolset' };
const CONTEXTOR_TEXT: Record<string, string> = { plain: 'Whole conversation', suggest: 'Suggestions', graph: 'Context graph' };
const EFFORT_TEXT: Record<string, string> = { off: 'Off', low: 'Low', medium: 'Medium', high: 'High' };
const KEEP_TEXT: Record<string, string> = { auto: 'Model default', keep: 'Keep', drop: 'This turn only' };

/** The fields of a chat a change line compares. */
export type ToldSettingsOf = Pick<Session, 'agent' | 'model' | 'mode' | 'contextor' | 'fnMode' | 'instructions' | 'citations' | 'reasoning' | 'systems' | 'instances'>;

/**
 * What changed between a chat before and after the person changed its settings, among the settings told to the model
 * (`TOLD_SETTINGS`), each with its value before and after in words (absent: the agent's own, or none). Empty when none
 * changed.
 */
export function describeChanges(before: ToldSettingsOf, after: ToldSettingsOf): SettingChange[] {
  const out: SettingChange[] = [];
  const add = (setting: ChatSettingKey, from: string | undefined, to: string | undefined): void => {
    if (from === to) return;
    out.push({ setting, label: chatSetting(setting).label, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) });
  };
  add('agent', before.agent, after.agent);
  add('model', modelChoiceText(before.model), modelChoiceText(after.model));
  add('reasoningEffort', before.reasoning?.effort === undefined ? undefined : EFFORT_TEXT[before.reasoning.effort], after.reasoning?.effort === undefined ? undefined : EFFORT_TEXT[after.reasoning.effort]);
  add('reasoningKeep', before.reasoning?.keep === undefined ? undefined : KEEP_TEXT[before.reasoning.keep], after.reasoning?.keep === undefined ? undefined : KEEP_TEXT[after.reasoning.keep]);
  add('mode', before.mode === undefined ? undefined : MODE_TEXT[before.mode.type] ?? before.mode.type, after.mode === undefined ? undefined : MODE_TEXT[after.mode.type] ?? after.mode.type);
  add('fnMode', before.fnMode === undefined ? undefined : fnModeLabel(before.fnMode), after.fnMode === undefined ? undefined : fnModeLabel(after.fnMode));
  add('instructions', before.instructions?.trim() || undefined, after.instructions?.trim() || undefined);
  add('contextor', before.contextor === undefined ? undefined : CONTEXTOR_TEXT[before.contextor.type] ?? before.contextor.type, after.contextor === undefined ? undefined : CONTEXTOR_TEXT[after.contextor.type] ?? after.contextor.type);
  add('citations', before.citations === true ? 'On' : 'Off', after.citations === true ? 'On' : 'Off');
  const systems = (s: ToldSettingsOf): string => `${s.systems === 'all' ? 'All systems' : s.systems.length === 0 ? 'No systems' : s.systems.join(', ')}${s.instances === undefined || Object.keys(s.instances).length === 0 ? '' : ` (instances: ${Object.entries(s.instances).map(([system, names]) => `${system}: ${names.join(', ')}`).join('; ')})`}`;
  add('systems', systems(before), systems(after));
  return out;
}

/**
 * The `<settings_changed>` block the model reads with the person's next message, from the change lines since their
 * last one. Instructions are left out (their own `<chat_instructions>` block says them), and so are systems (the
 * `<systems_changed>` block the hub already sends says what went on or off). Undefined when nothing is left to say.
 */
export function settingsChangedXml(changes: readonly SettingChange[]): string | undefined {
  const lines = changes.filter((change) => change.setting !== 'instructions' && change.setting !== 'systems').map(readable).map((change) => {
    const to = change.to ?? 'the agent’s own';
    return change.from === undefined ? `- ${change.label}: now ${to}.` : `- ${change.label}: ${change.from} → ${to}.`;
  });
  if (lines.length === 0) return undefined;
  return `<settings_changed note="The person changed these chat settings since their last message.">\n${lines.join('\n')}\n</settings_changed>`;
}

/** The tag the chat's own instructions are told in, on the person's message. */
export const CHAT_INSTRUCTIONS_TAG = 'chat_instructions';

/**
 * The `<chat_instructions>` block: the chat's own instructions, which the model follows with its system prompt (and
 * over it where they disagree); `changed` when they replace earlier ones, or say there are none now.
 */
export function chatInstructionsXml(text: string | undefined, why: 'first' | 'changed' | 'again'): string {
  if (text === undefined) {
    return `<${CHAT_INSTRUCTIONS_TAG} changed="true">The person removed this chat's own instructions: from this message on, follow only your system prompt.</${CHAT_INSTRUCTIONS_TAG}>`;
  }
  const note = why === 'changed'
    ? 'The person changed this chat\'s own instructions: from this message on these replace the earlier ones. Follow them along with your system prompt; where they disagree, these win.'
    : 'This chat\'s own instructions from the person. Follow them along with your system prompt, for this message and every later one; where they disagree, these win.';
  return `<${CHAT_INSTRUCTIONS_TAG}${why === 'changed' ? ' changed="true"' : ''} note="${note.replace(/"/g, '&quot;')}">\n${text.replace(/</g, '&lt;')}\n</${CHAT_INSTRUCTIONS_TAG}>`;
}

/**
 * Whether the chat's instructions are told with the next message, and why: the first time there are some, when they
 * changed (or were removed) since last told, or again when a compaction since summarized the message that told them.
 */
export function instructionsToTell(told: Session['instructionsTold'], instructions: string | undefined, compaction: string | undefined): { why: 'first' | 'changed' | 'again'; text: string | undefined } | undefined {
  const text = instructions?.trim() === '' ? undefined : instructions;
  if (told === undefined) return text === undefined ? undefined : { why: 'first', text };
  if (told.text !== text) return { why: told.text === undefined ? 'first' : 'changed', text };
  if (text !== undefined && told.compaction !== compaction) return { why: 'again', text };
  return undefined;
}
