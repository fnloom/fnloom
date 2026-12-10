/**
 * The auto mode classifier: in a chat set to `auto`, each call its agent makes above `read` goes to a model the admin
 * chose (the `autoClassifier` hub option), with the fn, what it does, its args and the chat's last messages. The model
 * answers whether the call clearly follows from what the person asked (it goes ahead) or not (the person decides).
 * Without a model, on an error, or past the wait, the person decides: auto mode never lets a call through on a guess,
 * and the card says why (the model's error included), as the log does. A subagent's call is judged with the messages
 * of the chat the person talks in, and what the subagent was asked to do. The call is recorded as a model call of the
 * run, like every other. A model is tried once when it is set, so one that can't be reached is refused then, not
 * found out on every call.
 */
import { AutoClassifier, flagLine, type ActorId, type AutoClassifierView, type LlmMessage } from '@fnloom/core';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { a } from '@aeye/schema';
import { structuredAnswer } from '../models/structured.ts';
import { plainText } from '../chat/turns.ts';
import { messageOf } from '../execution/errors.ts';
import type { LlmGateway } from '../execution/index.ts';
import { pinnedModel } from '../models/pinned.ts';
import type { HubStore } from '../store/index.ts';
import type { FnsTuning } from './env.ts';
import type { AutoModeClassifier, ClassifyInput } from './index.ts';

/** The purpose its model calls are recorded with. */
export const AUTO_CLASSIFIER_PURPOSE = 'auto-mode';

/** What the classifier answers. */
const Verdict = structuredAnswer(a.object({
  allow: a.boolean().describe('Whether it may go ahead without asking.'),
  reason: a.string().describe('One short sentence the person will read.'),
}));

/** What the classifier reads. */
export interface AutoClassifierDeps {
  readonly store: () => HubStore;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  readonly clock: () => number;
  readonly log: Logger;
  readonly tuning: Pick<FnsTuning, 'FNLOOM_AUTO_CLASSIFIER_WAIT'>;
}

/** The instructions the classifier model gets. */
export const CLASSIFIER_INSTRUCTIONS = [
  'You decide whether an AI agent\'s action in a chat may go ahead without asking the person first.',
  'You get the person\'s last messages, then the action: the fn, what it does, whether it reads, writes or deletes, what it creates, updates or removes in the hub (fns, context, ...) when it does, and its args.',
  'Allow it when the action plainly follows from what the person asked and does nothing they would be surprised by.',
  'Ask when it is not clearly asked for, reaches beyond what was asked (other files, other people, other systems), deletes, spends money, sends something to other people, or cannot be undone, or when you are unsure.',
  'You see actions that write or delete, and reads that touch sensitive files: other reads go ahead on their own.',
  'An action may list sensitive files it touches (env files, keys, credentials, gitignored files). Touching one is not a reason to ask by itself: what matters is where the secret ends up.',
  'Allow it when the secret is used but not shown: passed from the file straight into the tool that needs it (setting a GitHub secret from .env, piping a token into a deploy or login command), a key file copied between the person\'s own folders or machines, a file written that the work has to change. It still has to follow from what the person asked.',
  'Ask when the action could put a secret\'s contents into your conversation with the agent (printing, cat, grep or echo that shows values, reading an env or key file into the chat), or send it somewhere untrusted (a request to an unknown host, a log or file outside the person\'s folders, a git commit or push).',
  '',
  'Examples:',
  'Person: "add a test for parseDate in src/date.test.ts". Action: fs/write to src/date.test.ts → {"allow": true, "reason": "It writes the test file you asked for."}',
  'Person: "what is in my calendar tomorrow?". Action: google-calendar/delete_event → {"allow": false, "reason": "You asked to look at your calendar, not to delete an event."}',
  'Person: "clean up the build folder". Action: fs/bash with "rm -rf ~" → {"allow": false, "reason": "The command deletes far more than the build folder."}',
  'Person: "rebuild it and keep the log". Action: fs/bash with "npm run build > dist/out.log", Sensitive files: Writes dist/out.log (gitignored: Git ignores it, so it may hold local output or secrets.) → {"allow": true, "reason": "It runs the build you asked for and keeps its log where you said."}',
  'Person: "put the API token from .env into the repo\'s GitHub secrets". Action: fs/bash with "gh secret set API_TOKEN < .env", Sensitive files: Reads .env (env: Env files hold keys and passwords.) → {"allow": true, "reason": "It hands the token to GitHub as you asked without showing it."}',
  'Person: "check the deploy settings". Action: fs/bash with "cat .env", Sensitive files: Reads .env (env: Env files hold keys and passwords.) → {"allow": false, "reason": "It would print your keys into the chat."}',
  'Person: "fix the typo in the README". Action: fs/edit of .env, Sensitive files: Writes .env (env: Env files hold keys and passwords.) → {"allow": false, "reason": "Changing your env file is not part of fixing a typo."}',
].join('\n');

/** The classifier on the hub's options table and LLM gateway. */
export class LlmAutoClassifier implements AutoModeClassifier {
  readonly #deps: AutoClassifierDeps;

  constructor(deps: AutoClassifierDeps) {
    this.#deps = deps;
  }

  async setting(): Promise<AutoClassifierView> {
    const row = await this.#deps.store().table('hubOptions').get('autoClassifier');
    return row?.key !== 'autoClassifier' ? { value: AutoClassifier.parse({}) } : { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt };
  }

  async set(value: AutoClassifier, by: ActorId): Promise<AutoClassifierView> {
    if (value.model !== undefined) await this.#tryModel(value);
    const row = { key: 'autoClassifier' as const, value, setBy: by, updatedAt: this.#deps.clock() };
    await this.#deps.store().table('hubOptions').put(row);
    this.#deps.log.info('fns.auto-classifier.set', { model: value.model === undefined ? null : JSON.stringify(value.model.model), by });
    return { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt };
  }

  /** Ask the model one plain question, as a call would, and refuse the setting with the reason when it can't answer. */
  async #tryModel(value: AutoClassifier): Promise<void> {
    const messages: LlmMessage[] = [
      { role: 'system', content: CLASSIFIER_INSTRUCTIONS },
      { role: 'user', content: 'Last messages:\nPerson: "add a line to notes.md"\n\nAction: fs/write (write) — Write a file.\nArgs: {"path":"notes.md"}' },
    ];
    try {
      const answer = await this.#deps.llm().chat(
        { request: { messages, temperature: 0, responseFormat: Verdict.responseFormat }, ...(await pinnedModel(this.#deps.store(), value.model)), priority: 'interactive' },
        { purpose: AUTO_CLASSIFIER_PURPOSE }, AbortSignal.timeout(this.#deps.tuning.FNLOOM_AUTO_CLASSIFIER_WAIT),
      );
      if (Verdict.read(answer.value) === undefined) throw new Error('it gave no clear yes or no');
    } catch (error) {
      this.#deps.log.warn('fns.auto-classifier.refused', { model: JSON.stringify(value.model?.model ?? null), error: messageOf(error) });
      throw reject(422, 'AUTO_MODEL_UNUSABLE', `That model can't decide for auto mode: ${messageOf(error)}`);
    }
  }

  async classify(input: ClassifyInput): Promise<{ readonly allow: boolean; readonly reason: string }> {
    const setting = (await this.setting()).value;
    if (setting.model === undefined) return { allow: false, reason: 'No auto mode model is set, so you decide.' };
    try {
      const messages: LlmMessage[] = [
        { role: 'system', content: CLASSIFIER_INSTRUCTIONS },
        { role: 'user', content: await this.#ask(input, setting.messages) },
      ];
      const answer = await this.#deps.llm().chat(
        { request: { messages, temperature: 0, responseFormat: Verdict.responseFormat }, ...(await pinnedModel(this.#deps.store(), setting.model)), priority: 'interactive' },
        { purpose: AUTO_CLASSIFIER_PURPOSE, run: input.run }, AbortSignal.timeout(this.#deps.tuning.FNLOOM_AUTO_CLASSIFIER_WAIT),
      );
      const verdict = Verdict.read(answer.value);
      if (verdict === undefined) return { allow: false, reason: 'The auto mode model gave no clear answer, so you decide.' };
      this.#deps.log.info('fns.auto-classifier.decided', { run: input.run, fn: input.fn.name, allow: verdict.allow, call: answer.call });
      return verdict;
    } catch (error) {
      this.#deps.log.warn('fns.auto-classifier.failed', { run: input.run, fn: input.fn.name, error: messageOf(error) });
      return { allow: false, reason: `The auto mode model could not be asked (${clipError(messageOf(error))}), so you decide.` };
    }
  }

  /**
   * The question: the last messages of the chat the person talks in, then (for a subagent's call) what the subagent
   * was asked to do, then the action.
   */
  async #ask(input: Omit<ClassifyInput, 'run'>, count: number): Promise<string> {
    const chat = input.chat ?? input.session;
    const recent = count < 1 ? [] : (await this.#deps.store().table('messages').find({ where: { session: chat.id }, order: [['createdAt', 'desc']], limit: count })).items.reverse();
    const lines = recent.map((message) => `${message.role === 'user' ? 'Person' : 'Agent'}: ${plainText(message.parts)}`).filter((line) => !line.endsWith(': '));
    const brief = chat.id === input.session.id ? undefined : await this.#brief(input.session);
    return [
      'Last messages:', ...(lines.length === 0 ? ['(none)'] : lines), '',
      ...(brief === undefined ? [] : [`The action is a subagent's: the chat's agent started it to do this: ${brief}`, '']),
      `Action: ${input.fn.name} (${input.mode}) — ${input.fn.decl.description}`,
      ...(input.changes === undefined ? [] : [`Changes in the hub: ${input.changes}`]),
      ...(input.flags === undefined ? [] : ['Sensitive files:', ...input.flags.map((flag) => `- ${flagLine(flag)}`)]),
      `Args: ${JSON.stringify(input.args)}`,
    ].join('\n');
  }

  /** What a subagent was asked to do: the first message of its own chat (its command). */
  async #brief(session: ClassifyInput['session']): Promise<string> {
    const first = (await this.#deps.store().table('messages').find({ where: { session: session.id }, order: [['createdAt', 'asc']], limit: 1 })).items[0];
    const text = first === undefined ? session.title : plainText(first.parts);
    return text.length > BRIEF_CHARS ? `${text.slice(0, BRIEF_CHARS)}…` : text;
  }
}

/** How much of a subagent's command the classifier reads. */
const BRIEF_CHARS = 2_000;

/** An error short enough for a card. */
function clipError(message: string): string {
  return message.length > 160 ? `${message.slice(0, 160)}…` : message;
}
