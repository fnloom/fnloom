/**
 * The Dense Detail level's one line per answer (`DenseLine`): one summary of everything the answer did ("Searched 3
 * files, edited 2 files, ran 1 command"), and the latest fn with its live status ("Running tests…"). Fn labels read
 * verb first ("Search files", "Run command"), so each fn's calls become its verb in the past with their count; a label
 * that doesn't start with a known verb is "Used X". Pure, so it is tested alone.
 */
import { isSettled, type QualifiedName, type RunStatus } from '@fnloom/core';
import { fnLabel, lowerFirst } from './labels.ts';
import { runText, shownStatus, type RunView } from './runs.ts';
import { needsPerson } from './groups.ts';

/** Verbs a fn label may start with, and their past tense where it isn't the regular "-ed". */
const IRREGULAR: Readonly<Record<string, string>> = {
  run: 'ran', read: 'read', find: 'found', get: 'got', make: 'made', write: 'wrote', send: 'sent', set: 'set', put: 'put', take: 'took',
  give: 'gave', begin: 'began', build: 'built', choose: 'chose', draw: 'drew', keep: 'kept', let: 'let', show: 'showed', speak: 'spoke',
  think: 'thought', undo: 'undid', see: 'saw', bring: 'brought', buy: 'bought', pay: 'paid', say: 'said', tell: 'told', cut: 'cut',
  shut: 'shut', split: 'split', spend: 'spent', upload: 'uploaded', download: 'downloaded', do: 'did', go: 'went', feed: 'fed', reset: 'reset',
};

/** Verbs fn labels start with whose past is regular. */
const REGULAR = new Set([
  'search', 'list', 'edit', 'create', 'delete', 'update', 'add', 'remove', 'open', 'close', 'load', 'unload', 'save', 'fetch', 'call',
  'check', 'ask', 'move', 'copy', 'rename', 'query', 'look', 'start', 'stop', 'install', 'post', 'inspect', 'plan', 'expand', 'summarize',
  'compact', 'reply', 'invite', 'share', 'schedule', 'review', 'approve', 'decline', 'export', 'import', 'generate', 'render', 'convert',
  'parse', 'compare', 'replace', 'patch', 'apply', 'test', 'lint', 'format', 'browse', 'click', 'type', 'scroll', 'navigate', 'record', 'play',
  'pause', 'resume', 'cancel', 'restart', 'connect', 'disconnect', 'sync', 'index', 'embed', 'transcribe', 'translate', 'analyze', 'count',
  'sort', 'filter', 'merge', 'push', 'pull', 'commit', 'clone', 'deploy', 'watch', 'wait', 'notify', 'mention', 'remember', 'forget', 'recall',
  'note', 'draft', 'insert', 'append', 'fill', 'mark', 'pin', 'tag', 'label', 'archive', 'restore', 'resize', 'crop', 'describe', 'explain',
]);

/** A verb in the past: "search" → "searched", "run" → "ran", "copy" → "copied", "stop" → "stopped". */
export function pastTense(verb: string): string {
  const word = verb.toLowerCase();
  const irregular = IRREGULAR[word];
  if (irregular !== undefined) return irregular;
  if (word.endsWith('e')) return `${word}d`;
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ied`;
  if (/^[^aeiou]*[aeiou][^aeiouwxy]$/.test(word) && word.length <= 4) return `${word}${word.at(-1) ?? ''}ed`;
  return `${word}ed`;
}

/** Whether a label's first word is a verb this summary knows. */
function knownVerb(word: string): boolean {
  const lower = word.toLowerCase();
  return lower in IRREGULAR || REGULAR.has(lower);
}

/** A noun phrase in the plural ("file" → "files", "entry" → "entries"); a phrase already plural is left. */
export function plural(phrase: string): string {
  if (phrase === '') return phrase;
  if (/(s|x|z|ch|sh)$/i.test(phrase)) return /ss$|x$|z$|ch$|sh$/i.test(phrase) ? `${phrase}es` : phrase;
  if (/[^aeiou]y$/i.test(phrase)) return `${phrase.slice(0, -1)}ies`;
  return `${phrase}s`;
}

/** One fn's calls in words: "searched 3 files", "ran command", "used Bash 2 times". */
export function fnPhrase(label: string, count: number): string {
  const [first = '', ...rest] = label.split(/\s+/);
  const object = rest.join(' ').toLowerCase();
  if (!knownVerb(first)) return count === 1 ? `used ${label}` : `used ${label} ${count} times`;
  const past = pastTense(first);
  if (object === '') return count === 1 ? past : `${past} ${count} times`;
  return count === 1 ? `${past} ${object}` : `${past} ${count} ${plural(object)}`;
}

/** The most phrases a summary names; the rest are counted ("and 2 more"). */
export const DENSE_MOST = 4;

/** A run that failed and wasn't tried again (a failure the summary counts). */
const failedForGood = (run: Pick<RunView, 'status' | 'retried'>): boolean => run.status === 'failed' && run.retried !== true;

/**
 * The one summary of what an answer did, from its runs in call order: each fn's calls as its phrase, in the order
 * first called, joined ("Searched 3 files, edited 2 files and ran command"), the failures counted. With no runs:
 * "Thought it through" when it reasoned, "Working…" while it is still arriving, else nothing. While it arrives, `note` is
 * what the turn waits on now, from its status line ("Waiting for the model to answer (20 s)", "The model didn't answer
 * in 2 min: trying again in 2s"): said instead of "Working…", or after the summary, so the line never says only that
 * it works while nothing happens.
 */
export function denseSummary(runs: readonly Pick<RunView, 'fn' | 'status' | 'retried'>[], how: { readonly reasoned?: boolean; readonly streaming?: boolean; readonly note?: string | undefined } = {}): string {
  const note = how.streaming === true && how.note !== undefined && how.note !== '' ? how.note : undefined;
  if (runs.length === 0) return note ?? (how.streaming === true ? (how.reasoned === true ? 'Thinking…' : 'Working…') : how.reasoned === true ? 'Thought it through' : '');
  const counts = new Map<QualifiedName, number>();
  for (const run of runs) { counts.set(run.fn, (counts.get(run.fn) ?? 0) + 1); }
  const phrases = [...counts].map(([fn, count]) => fnPhrase(fnLabel(fn), count));
  const named = phrases.length > DENSE_MOST ? [...phrases.slice(0, DENSE_MOST - 1), `${phrases.length - DENSE_MOST + 1} more`] : phrases;
  const joined = named.length === 1 ? named[0] ?? '' : `${named.slice(0, -1).join(', ')} and ${named.at(-1) ?? ''}`;
  const failed = runs.filter(failedForGood).length;
  const text = `${joined.charAt(0).toUpperCase()}${joined.slice(1)}`;
  const done = failed === 0 ? text : `${text} · ${failed} failed`;
  return note === undefined ? done : `${done} · ${note}`;
}

/** The latest fn as the line shows it: its words now ("Reading notes.md…", "Read notes.md") and status. */
export interface DenseLatest {
  readonly text: string;
  readonly status: RunStatus;
  readonly busy: boolean;
}

/**
 * The fn the line names beside the summary: one that waits on the person first (an approval, a question), else the
 * latest called; undefined with no runs.
 */
export function denseLatest(runs: readonly RunView[]): DenseLatest | undefined {
  const run = runs.find(needsPerson) ?? runs.at(-1);
  if (run === undefined) return undefined;
  return { text: runText(run), status: shownStatus(run), busy: !isSettled(run.status) };
}

/** The summary and the latest fn in one string, for a title or a screen reader. */
export function denseLabel(summary: string, latest: DenseLatest | undefined): string {
  if (latest === undefined) return summary;
  return summary === '' ? latest.text : `${summary}. Latest: ${lowerFirst(latest.text)}`;
}
