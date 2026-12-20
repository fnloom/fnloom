/**
 * Model roles and limits as the models page shows them: what each role is for, the models that can do it (by the
 * capability the role needs), a role's setting read into the editor's fields and written back as a `RoleChoice`, and a
 * model's limits with where each came from. Pure, so it is tested alone.
 */
import {
  DEFAULT_DECIDE_THRESHOLD, isLiveModel, ModelLimits, ROLE_CAPABILITY, RoleChoice, type DictationEngine, type LimitSource, type ModelInfo, type ModelLimitsView, type ModelRole, type ModelRoleView, type ProviderId,
} from '@fnloom/core';
import type { Outcome } from '../../ui/index.ts';

/** What each role is for, and the ability its model needs (core's `ROLE_CAPABILITY`) in words. */
export const ROLE_WORDS = {
  chat: { label: 'Chat', about: 'The model agents answer with unless they choose one.', can: 'chat' },
  transcribe: { label: 'Transcription', about: 'Turns audio resources and recordings into text.', can: 'hear audio' },
  dictate: { label: 'Dictation', about: 'Turns what people say into the composer into text.', can: 'hear audio' },
  speak: { label: 'Speech', about: 'Reads answers aloud.', can: 'speak' },
  describe: { label: 'Image descriptions', about: 'Describes images so agents can read them, and answers questions about an image for a chat model that cannot see images.', can: 'see images' },
  ocr: { label: 'Text in images', about: 'Reads the text in images and scanned pages.', can: 'see images' },
  decide: {
    label: 'Decisions', about: 'A decision model answering yes/no questions: context crawls, systems reusing what they have, and suggestions when set to it.',
    can: 'decide',
  },
  metadata: {
    label: 'Context metadata', about: 'Writes each context item as the question it answers, when it applies and who asked, and splits an item that answers several questions. When not set it uses the decision model if that model can chat, else the chat model.',
    can: 'chat',
  },
  plan: { label: 'Planning', about: 'Turns a goal into a plan: the questions to settle, options for each, and what each option leads to. Called while a plan is made or planned deeper (unless the person picks another model there), and for the plan viewer’s quick knobs.', can: 'chat' },
  plan_agent: {
    label: 'Plan agent', about: 'Researches a plan with read fns (web pages, files, data) and stages the cited context it finds for you to approve with the plan. Its own settings (instructions, steps, research limits) are on its agent page. When not set it uses the Chat model.',
    can: 'chat',
  },
  sweep_check: {
    label: 'Context sweep checks', about: 'A decision model the context sweep asks about pairs of items: the same question, answers that contradict, related, one that should be split, one in the wrong group. When not set it uses the Decisions model.',
    can: 'decide',
  },
  sweep_write: {
    label: 'Context sweep writing', about: 'Writes the combined text when the context sweep proposes merging two items, and the parts when it proposes a split. When not set it uses the Context metadata model.',
    can: 'chat',
  },
  compact: {
    label: 'Compaction', about: 'Writes a chat’s summary when it is compacted and its estimated cost is the lowest (or always, with “Always use compaction model for compaction” on). The hub estimates each way: the chat’s own model reading its prompt cache while it is warm, the chat’s own model without it, and this one. When not set the chat’s own model always writes it.',
    can: 'chat',
  },
  image: {
    label: 'Pictures', about: 'Makes and edits pictures for systems that ask for them (a call that names its own model uses that one). Until one is set, fns that make or edit pictures are unavailable.',
    can: 'make pictures',
  },
  source_pick: {
    label: 'Source file picker', about: 'Decides from file names which files a context source imports, following each source’s decision instructions. When not set it uses the Decisions model.',
    can: 'decide',
  },
  chat_suggest: {
    label: 'Chat suggestions', about: 'Offers a few short messages a person might send next when an agent answers (switch them on in Settings › Hub). When not set it uses the Chat model.',
    can: 'chat',
  },
  action_messages: {
    label: 'Action messages', about: 'Writes the status messages of MCP actions, once per action or live for each call, when they are turned on in MCP servers. A small, fast model is enough. When not set it uses the Context metadata model.',
    can: 'chat',
  },
} as const satisfies Record<ModelRole, { label: string; about: string; can: string }>;

/**
 * What each role's model gets you, for the roles list and the role editor: the features that use it (`powers`, the
 * line under the role's name), when the hub calls its model and roughly how often (`calls`), what you get with a good
 * model there (`withIt`), what happens without one of its own (`without`, from the hub's fallbacks in
 * `models/roles.ts` and where each role is resolved), and what kind of model to pick (`pick`, with what a better or
 * a cheaper one changes).
 */
export const ROLE_PITCH = {
  chat: {
    powers: 'Every chat answer, subagents, and llm fns that name no model of their own.',
    calls: 'Every time an agent answers: one call to read the message and choose what to do, then one more after each round of tools it uses, so a busy answer can take several.',
    withIt: 'The model people talk to: it reads the request, picks the fns, and writes the answer. A stronger model plans better and calls tools more reliably.',
    without: 'Chats use the hub’s default, an automatic router that picks a model per call: it works, but you don’t choose the quality or the price.',
    pick: 'A strong model that is good with tools. This is where quality matters most.',
  },
  transcribe: {
    powers: 'Transcripts of audio files and recordings in Resources.',
    calls: 'Once for each audio file or recording added to Resources.',
    withIt: 'Recordings become text agents can read, quote and search, and meetings or voice notes become context.',
    without: 'Audio stays a file agents can’t read.',
    pick: 'A fast, cheap transcription model.',
  },
  dictate: {
    powers: 'The mic in the message box.',
    calls: 'Each time someone talks into the mic: the recording goes to the model, live as they speak when it streams.',
    withIt: 'Dictation works in every browser, with the model’s accuracy; a model that streams shows the words as people speak.',
    without: 'The browser’s own speech recognition: free and private, but missing in some browsers (Firefox shows no mic).',
    pick: 'A transcription model that streams live.',
  },
  speak: {
    powers: 'Spoken audio when a system asks the hub for speech.',
    calls: 'Only when a system asks the hub to read something aloud: once per request.',
    withIt: 'Systems can turn text into speech through the hub, under its budgets.',
    without: 'Speech requests from systems are refused.',
    pick: 'Any text-to-speech model.',
  },
  describe: {
    powers: 'Descriptions of pictures in Resources, and questions about a picture from a chat whose model can’t see images.',
    calls: 'Once for each picture added to Resources, and once each time a chat whose model can’t see asks about a picture.',
    withIt: 'Pictures are searchable by what is in them, and every chat model can work with images.',
    without: 'Pictures are only file names to agents, and a chat model that can’t see can’t use them.',
    pick: 'A cheap model that can see images.',
  },
  ocr: {
    powers: 'Text read out of pictures and scanned pages in Resources.',
    calls: 'Once for each picture or scanned page added to Resources.',
    withIt: 'Scanned PDFs, screenshots and photos of documents become text to search and quote.',
    without: 'Their text stays locked in the picture.',
    pick: 'A model that can see images and reads small print well.',
  },
  decide: {
    powers: 'Quick yes-or-no questions: which linked context to load (crawls), suggestions when set to a decision model, matching a plan’s questions to your context, systems’ reuse questions, and the roles below that borrow it.',
    calls: 'The most often of any role: a few short calls for many messages (which context and fns fit), more while context is crawled or a plan is checked, and whenever a role that borrows it runs. Each call is tiny.',
    withIt: 'The agent gets the right context and fns without a big model deciding, so answers are better and cheaper.',
    without: 'The jobs that ask it do less or don’t run: crawls stop at the first hits, plans can’t start, and the roles that borrow it have nothing to borrow.',
    pick: 'A small, fast decision model. It runs often, so cheap matters.',
  },
  metadata: {
    powers: 'Each context item written as the question it answers, when it applies and who it’s for, and splitting items that answer several questions.',
    calls: 'Once for each context item that is added or changed, a few items at a time in the background (and every few minutes it looks for any it missed).',
    withIt: 'Context is found and picked for the right messages, because each item says what it is for.',
    without: 'It borrows the Decisions model when that model can chat, else the Chat model, which costs more per item.',
    pick: 'A small, cheap chat model: it runs once for every new item.',
  },
  plan: {
    powers: 'Writes a plan’s questions and each question’s options, breadth first: “plan …” in a chat, New plan on the Context page, and Plan deeper (unless a model is picked there). Also the quick knobs in the plan viewer: more options, condense, break up, simpler words, recommend. It does not research; the Plan agent role does.',
    calls: 'When someone makes a plan or presses Plan deeper, and once for each knob pressed on a question. One call writes the first questions; then one call per open question writes its options and what each leads to, level by level, up to three at once, until the plan’s time, cost or size limit is reached. A plan is usually a few to a few dozen calls.',
    withIt: 'A plan lists every question to settle first, the options for each, and what each option leads to. Before a question joins the plan, search by meaning and the Decisions model check whether your context already asks or answers it, so it appears once and known answers are filled in.',
    without: 'No plans can be made: “plan …” in a chat and New plan don’t run, and no other model stands in. (Plans also need the Decisions model and search by meaning.)',
    pick: 'A strong reasoning model: it decides what the plan covers, so a better one asks sharper questions and more useful options. A cheaper one costs less per plan but its questions are more generic; the plan’s cost limit stops either.',
  },
  sweep_check: {
    powers: 'The context sweep’s checks: duplicates, answers that contradict, items to merge, split or move.',
    calls: 'Only when a sweep runs (started by hand, or on a group’s schedule): several short yes-or-no calls for each changed item and its nearest neighbours.',
    withIt: 'Context stays tidy as it grows, with every change proposed for someone to accept.',
    without: 'It borrows the Decisions model.',
    pick: 'A small decision model.',
  },
  sweep_write: {
    powers: 'The texts the sweep proposes: a merged item, or the parts of a split.',
    calls: 'Only when a sweep proposes a merge or a split: once per proposal.',
    withIt: 'Proposals come with ready-to-accept text.',
    without: 'It borrows the Context metadata model.',
    pick: 'A cheap chat model that writes clearly.',
  },
  compact: {
    powers: 'Summaries of long chats when they are compacted, when it is the cheapest way (or always, if you say so).',
    calls: 'Once each time a long chat is compacted, when it is the cheapest way to write the summary.',
    withIt: 'Long chats keep going for less: a cheap model with a big window writes the summary instead of an expensive chat model.',
    without: 'The chat’s own model writes every summary.',
    pick: 'A cheap model with a large context window.',
  },
  image: {
    powers: 'Making and editing pictures: the Images system’s make, edit, variations and background removal, and systems that ask for pictures.',
    calls: 'Once for each picture someone asks to make or edit.',
    withIt: 'Ask for a picture in any chat, or change one by marking it up.',
    without: 'Fns that make or edit pictures are unavailable; only crop, resize, convert and marks work.',
    pick: 'An image model; better ones follow instructions and draw text more reliably.',
  },
  source_pick: {
    powers: 'Which files a context source imports, file name by file name, when the source has decision instructions.',
    calls: 'When a source with decision instructions brings in new files: one short question per new file or folder, many asked in one call.',
    withIt: 'Sources bring in only what fits their instructions, from names alone, never the content.',
    without: 'It borrows the Decisions model.',
    pick: 'A small decision model.',
  },
  plan_agent: {
    powers: 'Research on a plan: it reads with the read fns you pick (web, files, data), searches your context, and stages what the plan needs and your context lacks, each piece citing its source, with notes for each question. Its instructions, steps and limits are under Admin › Fns › hub/plan_agent › Plan agent settings.',
    calls: 'Only when someone starts research on a plan (Research in the plan, or a chat asks for it): an agent run of up to its step limit, within the research’s minutes and dollars.',
    withIt: 'Plans come with the facts they need, checked against what your context already holds (new, updates, conflicts, already known).',
    without: 'It borrows the Chat model.',
    pick: 'A model good at using tools over many steps; research reads a lot, so a large window helps.',
  },
  chat_suggest: {
    powers: 'Suggested replies after each answer (switched on in Settings › Hub).',
    calls: 'Once after each agent answer, while suggested replies are switched on.',
    withIt: 'People carry a chat on with one tap.',
    without: 'It borrows the Chat model, which is slower and costs more for a few short lines.',
    pick: 'A small, fast chat model.',
  },
  action_messages: {
    powers: 'Clear running and result messages for MCP actions, instead of “Calling …”.',
    calls: 'Once for each MCP action the first time it runs (then remembered), or once per call when live messages are on.',
    withIt: 'People see what each outside tool is doing in plain words.',
    without: 'It borrows the Context metadata model.',
    pick: 'A small, fast chat model is enough.',
  },
} as const satisfies Record<ModelRole, { powers: string; calls: string; withIt: string; without: string; pick: string }>;

/** Where a role's setting came from, in words. */
export const ROLE_FROM_WORDS = { setting: 'Set here', env: 'Hub default', none: 'Off' } as const satisfies Record<ModelRoleView['from'], string>;

/**
 * The models that can do a role, the able ones first by name; the rest follow so a model aeye doesn't label can still be
 * picked. Never one that runs only in provider batches.
 */
export function modelsFor(role: ModelRole, models: readonly ModelInfo[]): { readonly able: readonly ModelInfo[]; readonly other: readonly ModelInfo[] } {
  const capability = ROLE_CAPABILITY[role];
  const byName = models.filter(isLiveModel).sort((a, b) => a.name.localeCompare(b.name));
  return { able: byName.filter((m) => m.capabilities.includes(capability)), other: byName.filter((m) => !m.capabilities.includes(capability)) };
}

/**
 * A role's editor: dictation's engine, the model (an id) and its pinned provider, a language, and the decide threshold.
 * Its fields are the dialog's `v-model`s, so they are written in place (not readonly).
 */
export interface RoleDraft {
  engine: DictationEngine['engine'];
  model: string;
  /** The pinned provider; '' for any that offers the model. */
  provider: ProviderId;
  language: string;
  /** The decide role's threshold as typed, 0 to 1. */
  threshold: string;
}

/** Whether a role has a language hint (the decide roles read no audio or images; the image role makes pictures from words). */
export function hasLanguage(role: ModelRole): boolean {
  return role !== 'decide' && role !== 'sweep_check' && role !== 'image';
}

/** The editor's fields for a role's current setting (empty when it has none, or chooses by category or automatically). */
export function roleDraft(view: ModelRoleView): RoleDraft {
  const choice = view.choice;
  const empty: RoleDraft = { engine: view.role === 'dictate' ? 'browser' : 'model', model: '', provider: '', language: '', threshold: String(DEFAULT_DECIDE_THRESHOLD) };
  if (choice === undefined) { return empty; }
  if (choice.role === 'decide') {
    return { ...empty, model: 'model' in choice.model ? choice.model.model : '', provider: choice.provider ?? '', threshold: String(choice.threshold) };
  }
  const language = choice.language ?? '';
  if (choice.role === 'dictate') {
    if (choice.engine.engine === 'browser') { return { ...empty, engine: 'browser', language }; }
    return { ...empty, engine: 'model', model: 'model' in choice.engine.model ? choice.engine.model.model : '', provider: choice.engine.provider ?? '', language };
  }
  return { ...empty, model: 'model' in choice.model ? choice.model.model : '', provider: choice.provider ?? '', language };
}

/** The setting the editor's fields make, or a sentence saying what is missing. */
export function roleChoiceOf(role: ModelRole, draft: RoleDraft): Outcome<RoleChoice> {
  const language = draft.language.trim();
  const pinned = { model: { model: draft.model.trim() }, ...(draft.provider === '' ? {} : { provider: draft.provider }) };
  const extra = language === '' ? {} : { language };
  if (role === 'dictate' && draft.engine === 'browser') { return { ok: true, value: RoleChoice.parse({ role, engine: { engine: 'browser' }, ...extra }) }; }
  if (draft.model.trim() === '') { return { ok: false, problem: 'Choose a model.' }; }
  if (role === 'decide') {
    const threshold = Number(draft.threshold);
    if (draft.threshold.trim() === '' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) { return { ok: false, problem: 'The threshold is a probability from 0 to 1.' }; }
    return { ok: true, value: RoleChoice.parse({ role, ...pinned, threshold }) };
  }
  const parsed = RoleChoice.safeParse(role === 'dictate' ? { role, engine: { engine: 'model', ...pinned }, ...extra } : { role, ...pinned, ...extra });
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, problem: parsed.error.issues[0]?.message ?? 'That setting isn’t valid.' };
}

/**
 * What a role resolves to now, in words: the model and provider (and the decide threshold), or why it can't be used; for
 * a role borrowing another role's model (metadata), which one and why.
 */
export function resolvedText(view: ModelRoleView): string {
  if (view.choice?.role === 'dictate' && view.choice.engine.engine === 'browser') { return 'The browser’s own speech recognition (no model call).'; }
  const resolved = view.resolved;
  if (resolved === undefined) { return view.from === 'none' ? 'Not set: this job is off.' : 'Not checked yet.'; }
  if ('problem' in resolved) { return view.fallback?.reason ?? resolved.problem; }
  const threshold = view.choice?.role === 'decide' ? ` · yes at ${Math.round(view.choice.threshold * 100)}% or more` : '';
  const borrowed = view.fallback === undefined ? '' : ` · ${view.fallback.reason}`;
  return `${resolved.model} on ${resolved.provider}${threshold}${borrowed}`;
}

/** How a transcription model's text comes back, in words (`ModelInfo.transcription`). */
export const STREAMING_WORDS = {
  live: 'Streams live: the text appears while people speak.',
  text: 'Streams its text once the recording ends.',
  none: 'Sends the recording when it ends; the text comes in one piece.',
} as const satisfies Record<NonNullable<ModelInfo['transcription']>, string>;

/** How a hearing role's model streams, in words; undefined for other roles, the browser engine, or no such model. */
export function streamingText(role: ModelRole, model: Pick<ModelInfo, 'transcription'> | undefined): string | undefined {
  if (role !== 'dictate' && role !== 'transcribe') { return undefined; }
  return model?.transcription === undefined ? undefined : STREAMING_WORDS[model.transcription];
}

/** A role's language hint, when it has one. */
export function roleLanguage(view: ModelRoleView): string | undefined {
  return view.choice === undefined || view.choice.role === 'decide' ? undefined : view.choice.language;
}

/** Whether a role works now. */
export function roleWorks(view: ModelRoleView): boolean {
  return view.resolved !== undefined && !('problem' in view.resolved);
}

/**
 * Whether a role has no model at all: not set here, no hub default, and borrowing no other role's. Its job doesn't run
 * (or falls back to less). Dictation isn't counted: without a model the browser hears it.
 */
export function roleUnset(view: Pick<ModelRoleView, 'role' | 'from' | 'fallback'>): boolean {
  return view.from === 'none' && view.fallback === undefined && view.role !== 'dictate';
}

/** The warning on a role with no model: "No model: Transcription won’t work.", then what happens without it. */
export function unsetText(role: ModelRole): string {
  return `No model: ${ROLE_WORDS[role].label} won’t work. ${ROLE_PITCH[role].without}`;
}

/** The count at the top of the roles: "3 roles have no model" (empty when every role has one). */
export function unsetSummary(count: number): string {
  if (count === 0) { return ''; }
  return count === 1 ? '1 role has no model' : `${count} roles have no model`;
}

/** The roles as listed: those with no model first (in their own order), then the rest; or only those, for "Not set". */
export function rolesShown<T extends Pick<ModelRoleView, 'role' | 'from' | 'fallback'>>(rows: readonly T[], show: 'all' | 'unset'): T[] {
  const unset = rows.filter(roleUnset);
  return show === 'unset' ? unset : [...unset, ...rows.filter((row) => !roleUnset(row))];
}

// ─── Limits ───────────────────────────────────────────────────────────────────

/** Each limit's words. */
export const LIMIT_WORDS = {
  contextWindow: { label: 'Context window', unit: 'tokens', about: 'The window the provider serves (Ollama’s num_ctx), not what the model was trained to.' },
  maxOutputTokens: { label: 'Reply', unit: 'tokens', about: 'The most a reply may be.' },
  reasoningTokens: { label: 'Reasoning', unit: 'tokens', about: 'Kept for a reasoning model to think, on top of the reply.' },
  charsPerToken: { label: 'Characters per token', unit: 'chars', about: 'For estimates, before calibration.' },
} as const satisfies Record<keyof ModelLimits, { label: string; unit: string; about: string }>;

/** The limit fields, in order. */
export const LIMIT_FIELDS = Object.keys(LIMIT_WORDS).filter((key): key is keyof ModelLimits => key in LIMIT_WORDS);

/** Where a limit came from, in words. */
export const LIMIT_SOURCE_WORDS = { admin: 'Set here', probe: 'Provider', 'model-info': 'Model info', default: 'Hub default' } as const satisfies Record<LimitSource, string>;

/** The editor's text for each limit: the admin's own value, or blank when another source fills it. */
export function limitsDraft(view: ModelLimitsView): Record<keyof ModelLimits, string> {
  const own = (field: keyof ModelLimits): string => (view.sources[field] === 'admin' ? String(view.limits[field]) : '');
  return { contextWindow: own('contextWindow'), maxOutputTokens: own('maxOutputTokens'), reasoningTokens: own('reasoningTokens'), charsPerToken: own('charsPerToken') };
}

/** The limits the editor's text makes: blank leaves a field to the next source; a field that isn't a number is a problem. */
export function limitsOf(draft: Readonly<Record<keyof ModelLimits, string>>): Outcome<ModelLimits> {
  const limits: Record<string, number> = {};
  for (const field of LIMIT_FIELDS) {
    const text = draft[field].trim();
    if (text === '') { continue; }
    const value = Number(text);
    if (!Number.isFinite(value)) { return { ok: false, problem: `${LIMIT_WORDS[field].label} must be a number.` }; }
    limits[field] = value;
  }
  // the bounds (a whole number of tokens, at least 256 for a window, …) are the schema's
  const parsed = ModelLimits.safeParse(limits);
  if (parsed.success) { return { ok: true, value: parsed.data }; }
  const issue = parsed.error.issues[0];
  const field = LIMIT_FIELDS.find((f) => f === issue?.path[0]);
  return { ok: false, problem: `${field === undefined ? 'A limit' : LIMIT_WORDS[field].label}: ${issue?.message ?? 'not valid'}.` };
}

/** A model's key among every provider's models: its provider and id. */
export function modelKey(model: { readonly provider: string; readonly id: string }): string {
  return `${model.provider}/${model.id}`;
}

/**
 * The roles each model fills now, by `modelKey`: what systems' aeye (`ctx.ai()`, the hub link's `models`) is told
 * beside each model, so a system picks the hub's chat or transcription model by role.
 */
export function rolesByModel(roles: readonly ModelRoleView[]): ReadonlyMap<string, readonly ModelRole[]> {
  const filled = new Map<string, ModelRole[]>();
  for (const view of roles) {
    const resolved = view.resolved;
    if (resolved === undefined || !('model' in resolved)) { continue; }
    const key = modelKey({ provider: resolved.provider, id: resolved.model });
    filled.set(key, [...(filled.get(key) ?? []), view.role]);
  }
  return filled;
}

/** How many limit rows the Limits tab shows a page at a time. */
export const LIMITS_PAGE = 50;

/**
 * The Limits tab's rows: those whose model matches every word typed, only those with a limit an admin changed when
 * asked, the first `pages` pages of them; with how many match, how many there are, and whether more are left.
 */
export function pageOfLimits(rows: readonly ModelLimitsView[], query: { readonly text: string; readonly changed: boolean; readonly pages: number }): { readonly rows: readonly ModelLimitsView[]; readonly total: number; readonly all: number; readonly more: boolean } {
  const words = query.text.toLowerCase().split(/\s+/).filter((word) => word !== '');
  const matched = rows.filter((row) => words.every((word) => row.model.toLowerCase().includes(word)) && (!query.changed || Object.values(row.sources).some((source) => source === 'admin')));
  const shown = matched.slice(0, query.pages * LIMITS_PAGE);
  return { rows: shown, total: matched.length, all: rows.length, more: shown.length < matched.length };
}
