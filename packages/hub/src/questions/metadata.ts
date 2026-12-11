/**
 * Metadata extraction: the metadata model (the `metadata` role, which falls back to the
 * decide role's model) reads one context item and writes it as the questions it answers. For each question: the
 * question in one sentence, when it is the right thing to read, who would ask it (a person, a system, or something to
 * research), the date after which the answer should be looked at again, and the part of the item's text that answers
 * it. An item that answers one question gets its question and the rest filled in; one that answers several is split
 * into one item per question (`apply.ts`). The prompt explains what a context item is and what each field is for,
 * because the model reads nothing but this call. Its answer's shape is one `@aeye/schema` schema (`models/structured.ts`),
 * never spelled out in the prompt.
 */
import { a } from '@aeye/schema';
import { CONTEXT_ASKERS, itemAttribution, type ContextAskedBy, type ContextRecord, type LlmMessage, type ResolvedRole } from '@fnloom/core';
import type { LlmGateway } from '../execution/index.ts';
import { defaultPlace, timeInfo } from '../execution/time.ts';
import { structuredAnswer } from '../models/structured.ts';

export { metadataHash } from './pending.ts';

/** The purpose the metadata model's calls are recorded with. */
export const METADATA_PURPOSE = 'context-metadata';

/** The most characters of an item's content the model reads. */
export const METADATA_CONTENT_MAX = 12_000;

/** One question an item answers, as the model writes it. */
export interface ExtractedQuestion {
  readonly question: string;
  readonly when: string;
  readonly askedBy: ContextAskedBy;
  /** ms since the epoch, when the answer should be looked at again; absent when it has no shelf life. */
  readonly validUntil?: number;
  /** The part of the item's text that answers this question (the whole text when it answers one). */
  readonly answer: string;
}

/** What the model answers. */
const Extracted = structuredAnswer(a.object({
  questions: a.array(a.object({
    question: a.string().describe('The question, in one plain sentence ending with a question mark.'),
    when: a.string().describe('When reading this is the right thing to do, as one sentence starting with "When".'),
    askedBy: a.enum(CONTEXT_ASKERS).describe('Who would ask it: person, system or research.'),
    validUntil: a.string().describe('The date (YYYY-MM-DD) after which the answer should be checked again, or an empty string when it has none.'),
    answer: a.string().describe('The part of the text that answers this question, copied as written.'),
  })).describe('One entry per separate question the text answers, in the order the text answers them.'),
}));

/**
 * What the metadata model is told. It knows nothing but this call, so it is told what a context item is, why each
 * field matters and how the hub uses it, and what a good split looks like. General on purpose: no subject matter.
 */
export const METADATA_INSTRUCTIONS = [
  'You write the metadata of one context item for an AI agent harness.',
  '',
  'What a context item is: a piece of knowledge the harness keeps so that AI agents (models that can only call fns, the harness\'s word for the actions and lookups it offers) can use it later. An item can be a guide a system ships, a memory a person or an agent saved, or a piece of a document. Later, when an agent works on a request, the harness searches the items and puts the ones that fit in front of the agent. The agent never sees this conversation, only the items.',
  '',
  'Every item is treated as the answer to one question. Searches compare a request with each item\'s question, so the question decides when the item is found. Your job is to write the questions the item answers, and for each one:',
  '- question: the question the text answers, in one plain sentence ending with a question mark, worded the way someone who needs the answer would ask it. Name the subject plainly; never write "this", "the item" or "the text". If the text is an instruction or a rule, the question is what someone would ask to need it ("How should replies to new customers be worded?").',
  '- when: one sentence starting with "When" that tells an agent in which situations reading the answer is the right thing to do ("When writing a reply to a new customer."). Describe the situation, not the answer.',
  '- askedBy: who would ask the question. "person" when a person would ask it about their own life, work, preferences or decisions; "system" when it is about how a piece of software, a system or the harness itself works or should be used (guides, references, how-tos); "research" when the answer is a fact about the world that could be looked up or checked again.',
  '- validUntil: the date (YYYY-MM-DD) after which the answer may no longer be true and should be checked again, only when the text itself says or clearly implies one (a deadline, a temporary arrangement, a dated plan). Otherwise an empty string. Today\'s date is given with the item.',
  '- answer: the part of the text that answers this question, copied as it is written (you may leave out headings and lines that belong to other questions). Never add facts that are not in the text.',
  '',
  'One question or several: most items answer one question. Write one entry when the whole text answers a single question, even a long text with several steps, sections or examples about the same thing. Write several entries only when the text holds separate pieces of knowledge that someone would look for separately, each of which makes sense on its own; then each entry\'s answer is only its own part, and together the answers cover the whole text. Never split a sequence of steps, a list that belongs together, or one explanation with its examples.',
  '',
  'If the item already has a question or a "when" (given below as "Given question" or "Given when"), keep it for the first entry and fill in the rest.',
].join('\n');

/** The item as the model reads it. */
export function metadataPrompt(record: Pick<ContextRecord, 'name' | 'decl'>, today: string): string {
  const { decl } = record;
  const content = decl.content ?? '';
  return [
    `Today's date: ${today}`,
    `Item: ${record.name}`,
    ...(decl.title === undefined ? [] : [`Title: ${decl.title}`]),
    `Description: ${decl.description}`,
    ...(decl.question === undefined ? [] : [`Given question: ${decl.question}`]),
    ...(decl.when === undefined ? [] : [`Given when: ${decl.when}`]),
    ...(decl.tags.length === 0 ? [] : [`Tags: ${decl.tags.join(', ')}`]),
    '',
    'Text:',
    content.length > METADATA_CONTENT_MAX ? `${content.slice(0, METADATA_CONTENT_MAX)}\n[… the rest of the text is left out]` : content,
  ].join('\n');
}

/** What the extractor needs: the gateway that makes the call and the role's model. */
export interface MetadataExtractorDeps {
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  /** The metadata role's model now, or undefined while it has none. */
  readonly model: () => Promise<ResolvedRole | undefined>;
  readonly clock: () => number;
}

/** What one extraction gave: the model that answered and the questions (at least one). */
export interface Extraction {
  readonly model: string;
  readonly questions: readonly ExtractedQuestion[];
}

/** Why an extraction gave nothing. */
export class ExtractionFailed extends Error {}

/** Reads items with the metadata model. */
export class MetadataExtractor {
  readonly #deps: MetadataExtractorDeps;

  constructor(deps: MetadataExtractorDeps) {
    this.#deps = deps;
  }

  /** Whether the metadata role has a model now. */
  async ready(): Promise<boolean> {
    return (await this.#deps.model()) !== undefined;
  }

  /** The questions an item answers. Throws `ExtractionFailed` when there is no model, no text, or no usable answer. */
  async extract(record: Pick<ContextRecord, 'name' | 'decl'> & Partial<Pick<ContextRecord, 'system' | 'origin' | 'owner' | 'group' | 'createdBy'>>, signal: AbortSignal): Promise<Extraction> {
    const model = await this.#deps.model();
    if (model === undefined) throw new ExtractionFailed('No metadata model is set (an admin sets the Context metadata role; without one it uses the Decisions model when that model can chat, else the Chat model, and is off while no Decisions model is set).');
    if ((record.decl.content ?? '').trim() === '') throw new ExtractionFailed(`${record.name} has no text to read.`);
    // background work with no person: today in the hub's default zone (FNLOOM_TIME_ZONE), not always UTC's
    const today = timeInfo(this.#deps.clock(), defaultPlace().timeZone).local.slice(0, 10);
    const messages: LlmMessage[] = [
      { role: 'system', content: METADATA_INSTRUCTIONS },
      { role: 'user', content: metadataPrompt(record, today) },
    ];
    const answer = await this.#deps.llm().chat(
      { request: { messages, responseFormat: Extracted.responseFormat }, model: { model: model.model }, provider: model.provider },
      // an item's wording is its group's and owner's spend (`core/context-costs.ts`)
      { purpose: METADATA_PURPOSE, ...(record.system === undefined ? {} : { attribution: itemAttribution({ ...record, system: record.system }, 'wording') }) }, signal,
    );
    const read = Extracted.read(answer.value);
    const questions = (read?.questions ?? []).flatMap((entry): ExtractedQuestion[] => {
      const question = entry.question.trim();
      if (question === '') return [];
      const until = entry.validUntil.trim() === '' ? Number.NaN : Date.parse(entry.validUntil.trim());
      return [{
        question: question.slice(0, 500), when: entry.when.trim().slice(0, 500) || `When someone asks: ${question}`.slice(0, 500), askedBy: entry.askedBy,
        ...(Number.isFinite(until) ? { validUntil: until } : {}), answer: entry.answer.trim(),
      }];
    });
    if (questions.length === 0) throw new ExtractionFailed(`The metadata model gave no question for ${record.name}.`);
    return { model: answer.model, questions };
  }
}
