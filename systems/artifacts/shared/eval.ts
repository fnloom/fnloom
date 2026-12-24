/**
 * The args and results `doc_eval`, `deck_eval` and `sheet_eval` share: one task done for every section, page, slide,
 * cell or row, with answers to pick from, several named answers from one read, and what came of it in a form that
 * never hides what has no answer.
 */
import { g, type Infer } from '@fnloom/sdk';

/** What waits for the person to agree to its cost (made here, so both files can use it). */
export const Waiting = g.obj({
  run: g.field(g.text(), { docs: 'The proposed run: it starts once the person agrees.' }),
  cost: g.field(g.optional(g.num({ min: 0 })), { docs: 'What it should cost, in US dollars; not there when the model has no price.' }),
  says: g.text(),
});

/** The most options a question may have. */
export const MOST_OPTIONS = 100;
/** The most fns an item may be given. */
export const MOST_FNS = 20;
/** The most named answers from one read. */
export const MOST_FIELDS = 12;

const OptionArg = g.or([g.text({ minLength: 1, maxLength: 200 }), g.obj({ value: g.text({ minLength: 1, maxLength: 200 }), means: g.text({ minLength: 1, maxLength: 1000 }) })]);
const OptionsArg = g.list(OptionArg, { minLength: 2, maxLength: MOST_OPTIONS });

const FieldArg = g.obj({
  instructions: g.field(g.optional(g.text({ minLength: 1, maxLength: 4000 })), { docs: 'What this answer is, when its name doesn\'t say.' }),
  options: g.field(g.optional(OptionsArg), { docs: 'The answers there are, as in `options`; left out, free text.' }),
});

/** The args the three evals share. */
export const EVAL_ARGS = {
  instructions: g.field(g.text({ minLength: 1, maxLength: 20_000 }), { docs: 'What to find out or write about each item, on its own: the model that does it sees this, the options and the items, and nothing of your chat, so say all it needs (what the words mean, where the line is, how long an answer, in which language).' }),
  options: g.field(g.optional(OptionsArg), { docs: 'The answers there are: the answer is always exactly one of them. Plain values (["Yes", "No"]) or {value, means}: say what a value means wherever it could be read two ways, it makes the answers better. Give one for "none of these" when that can happen. Left out, the answer is free text.' }),
  rank: g.field(g.optional(g.obj({
    levels: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 300 }), { minLength: 2, maxLength: 10 })), { docs: 'What the levels mean, lowest first ("Not about it", "Mentions it", "All about it"). Say it whenever you can: it makes the scores even. Left out, five levels from "not at all" to "completely".' }),
    top: g.field(g.optional(g.num({ min: 1, max: 100, whole: true })), { docs: 'How many to list, the highest first (default 20). `more` has them all when there are more.' }),
  })), { docs: 'Score every item from 0 to 100 and list the highest first, instead of an answer: `instructions` say what is measured ("how urgent is this", "how well does this fit the job: …"). Each is scored on its own by the same levels, so many can have the same score. Not together with `options` or `fields`. With `saveTo` each item\'s score is saved beside it.' }),
  fields: g.field(g.optional(g.record(FieldArg)), { docs: `Several named answers from one read of each item, instead of a single one: {"topic": {"options": ["Price", "Quality"]}, "summary": {"instructions": "One sentence"}}. Cheaper than calling once for each. At most ${String(MOST_FIELDS)}; not together with \`options\`.` }),
  summary: g.field(g.optional(g.text({ minLength: 1, maxLength: 4000 })), { docs: 'After all items are answered, also write one text over all the answers: say what it should tell ("The three commonest complaints, with an example of each, in under 150 words"). It reads the answers, not the items, so have the answers hold what it needs (with `rank` it reads the scores and the content of the highest items). It comes back as `summary`.' }),
  sample: g.field(g.optional(g.num({ min: 1, max: 100, whole: true })), { docs: 'Do only this many items, the first ones, and say what the rest should cost: a cheap look at the answers before a large run. Nothing is saved anywhere, and the full call after it doesn\'t pay for them again.' }),
  fns: g.field(g.optional(g.list(g.text({ minLength: 1 }), { minLength: 1, maxLength: MOST_FNS })), { docs: 'Fns the model may CALL while it works on an item, by full name as your tools spell them (["fs__read", "notes__add"]): only these, for each item on its own. They really run, once or more for every item, so 300 rows can mean 300 or more calls, and what they change or send is not undone with this call\'s undo. Each call is the person\'s: the same rules, refusals and approvals as when you call it. Say in `instructions` exactly what to call them for and when not to. Leave it out when the item\'s own content is enough: it is many times slower and costlier than without. Not with `sample` or a kind of picture.' }),
  fresh: g.field(g.optional(g.bool()), { docs: 'Ask everything again. Usually an item asked the same thing before gives the answer it gave then, for free; only changed items are asked.' }),
} as const;

/** One answer: a text, or a number for a score (text first, or "007" would be read as 7). */
const AnswerValue = g.or([g.text(), g.num()]);

const CallsMade = g.field(g.optional(g.list(g.obj({ fn: g.text(), count: g.num({ min: 1, whole: true }), failed: g.num({ min: 0, whole: true }) }))), { docs: 'With `fns`: what was called for it, how often, and how many of those calls failed or were refused.' });

/** What the three evals answer. */
export const EVAL_RESULT = {
  says: g.field(g.text(), { docs: 'What was done and what was not, in words: how many have an answer, how many failed, were left or were blank.' }),
  complete: g.field(g.bool(), { docs: 'true only when every item that isn\'t blank has an answer (and it was saved, where it is saved) and, with `fns`, no call failed. When false, tell the person what is missing (`says`, `failed`, `waiting`); never report the work as done.' }),
  results: g.field(g.list(g.obj({
    at: g.field(g.text(), { docs: 'Which item.' }),
    value: g.optional(AnswerValue),
    values: g.field(g.optional(g.record(AnswerValue)), { docs: 'With `fields`: the answers by name.' }),
    sure: g.field(g.optional(g.num({ min: 0, max: 1 })), { docs: 'How sure the model was, when it was not very.' }),
    calls: CallsMade,
  })), { docs: 'The answers in order: the first 100 (`more` has them all). Empty when they were saved to the sheet, but not with `fns`.' }),
  counts: g.field(g.optional(g.record(g.num({ min: 0, whole: true }))), { docs: 'How many got each option ("Yes": 12), with fields as "topic: Price". It covers all answers, also those not listed.' }),
  summary: g.field(g.optional(g.text()), { docs: 'The text over all answers, when one was asked for. Not there after a sample or while something waits.' }),
  answered: g.num({ min: 0, whole: true }),
  blank: g.field(g.num({ min: 0, whole: true }), { docs: 'Items with nothing in them, which weren\'t asked about.' }),
  failed: g.field(g.list(g.obj({ at: g.text(), why: g.text(), calls: CallsMade })), { docs: 'Items without an answer, with why (the first 50; `says` counts them all). Calling again with the same args asks only these; with `fns` it does every item again, so name only these then, and look at their `calls` first: what they did is done.' }),
  left: g.field(g.num({ min: 0, whole: true }), { docs: 'Items not asked, because it stopped or waits.' }),
  remembered: g.field(g.num({ min: 0, whole: true }), { docs: 'Answers used from before, for free.' }),
  rechecked: g.field(g.num({ min: 0, whole: true }), { docs: 'Answers the first model was unsure of, which a stronger one gave.' }),
  cost: g.field(g.num({ min: 0 }), { docs: 'What it cost, in US dollars.' }),
  models: g.list(g.text()),
  rest: g.field(g.optional(g.obj({ items: g.num({ min: 0, whole: true }), cost: g.optional(g.num({ min: 0 })) })), { docs: 'After a sample: how many items are left and what they should cost in US dollars.' }),
  more: g.field(g.optional(g.text()), { docs: 'All the results as a JSON resource, when they are too many to list here.' }),
  waiting: g.field(g.optional(Waiting), { docs: 'It waits for the person to agree to the cost: tell them and end your turn.' }),
} as const;

/** What doc_rewrite and deck_rewrite answer, beside the artifact. */
export const REWRITE_RESULT = {
  says: g.field(g.text(), { docs: 'What was rewritten and what was not, in words.' }),
  complete: g.field(g.bool(), { docs: 'true only when every piece was rewritten (or needed no change) and saved. When false, tell the person what is as it was.' }),
  changed: g.field(g.list(g.text()), { docs: 'What was rewritten.' }),
  same: g.field(g.num({ min: 0, whole: true }), { docs: 'How many the instructions changed nothing in.' }),
  failed: g.field(g.list(g.obj({ at: g.text(), why: g.text() })), { docs: 'What could not be rewritten and is as it was, with why.' }),
  moved: g.field(g.list(g.text()), { docs: 'What was changed by someone while this ran, and so was NOT written over. Call again for these.' }),
  left: g.field(g.num({ min: 0, whole: true }), { docs: 'How many were not looked at, because it stopped or waits.' }),
  cost: g.field(g.num({ min: 0 }), { docs: 'What it cost, in US dollars.' }),
  models: g.list(g.text()),
  waiting: g.field(g.optional(Waiting), { docs: 'It waits for the person to agree to the cost: tell them and end your turn. Nothing was changed yet.' }),
} as const;
const _Rewrite = g.obj(REWRITE_RESULT);
export type RewriteResultValue = Infer<typeof _Rewrite>;

/** What a picture of a page or slide doesn't show. */
export const EvalNotes = g.field(g.optional(g.list(g.text())), { docs: 'With pictures: what could not be drawn on them (a chart, a photo), so the answers don\'t count it.' });

const _Result = g.obj(EVAL_RESULT);
export type EvalResultValue = Infer<typeof _Result>;
/** The shared args as a run gets them. */
const _Args = g.obj(EVAL_ARGS);
export type EvalArgsValue = Infer<typeof _Args>;

/** What the instructions of all three say. */
export const EVAL_USE = [
  'The items are done in bulk by models an admin sets for this, many to a call, so it is far faster and cheaper than reading them yourself one by one, and it doesn\'t fill your chat.',
  'Each item is judged alone: it can\'t compare items or count across them (`counts`, `rank` and `summary` do that).',
  'With `fns` the model also calls the fns you name for each item ("look up each customer in the database and say if they are active", "add a note for each complaint"): they really run for every item, so name only the ones it needs, and only when the person wants that done for all of them. Such answers are never remembered.',
  'Over the admin\'s cost limit it answers `waiting` instead: tell the person the cost and end your turn. Read `complete` before you say it is done.',
].join(' ');

