/**
 * What an import's model work costs and who agrees to it: the model an admin set for a role with its price, an estimate
 * before the call, and the runs a person was asked about because the estimate was over the admin's `askOver` (kept in
 * the system's state folder, so a restart between the question and the answer doesn't ask twice).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { formatCost, type ApprovalPreview } from '@fnloom/core';
import { roleModelId, type HarnessAi } from '@fnloom/sdk/server';
import { z } from 'zod';

/** The model a role's calls go to. */
export interface RoleModel {
  /** What a call names it by (`role/ocr`). */
  readonly id: string;
  readonly name: string;
  /** US dollars per million tokens, when the hub knows them. */
  readonly price?: { readonly input: number; readonly output: number };
}

/** The tokens some calls are expected to take. */
export interface Tokens { readonly input: number; readonly output: number }

/** An estimate: what it would cost, or undefined when the model's price isn't known. */
export function costOf(model: RoleModel, tokens: Tokens): number | undefined {
  return model.price === undefined ? undefined : (tokens.input * model.price.input + tokens.output * model.price.output) / 1_000_000;
}

/** The model an admin set for a role, or undefined when there is none. */
export function roleModel(ai: HarnessAi, role: 'ocr' | 'chat'): RoleModel | undefined {
  const id = roleModelId(role);
  const found = ai.models.list().find((model) => model.id === id);
  if (found === undefined) { return undefined; }
  const { input, output } = found.pricing.text ?? {};
  return { id, name: found.name.replace(/ \(the \w+ role\)$/, ''), ...(input === undefined || output === undefined ? {} : { price: { input, output } }) };
}

/** What a model answered, and what it cost. */
export interface Answered {
  readonly text: string;
  readonly cost: number;
  /** It stopped at the most it may write. */
  readonly cut: boolean;
}
/** One question to a model, with pictures as data urls. */
export interface Question {
  readonly system: string;
  readonly text: string;
  readonly pictures?: readonly string[];
  /** The most it may write, in tokens. */
  readonly most: number;
}
export type Ask = (question: Question) => Promise<Answered>;

/** Questions to one model through the hub, which records and prices each. */
export function askerOf(ai: HarnessAi, model: RoleModel, signal: AbortSignal): Ask {
  return async ({ system, text, pictures = [], most }) => {
    const answer = await ai.chat.get({
      messages: [{ role: 'system', content: system }, { role: 'user', content: [{ type: 'text', content: text }, ...pictures.map((content) => ({ type: 'image' as const, content }))] }],
      maxTokens: most,
    }, { metadata: { model: model.id }, signal });
    return { text: answer.content, cost: answer.usage?.cost ?? 0, cut: answer.finishReason === 'length' };
  };
}

/** How long an agreed run is remembered while it waits for the person. */
const KEEP_FOR = 14 * 24 * 60 * 60 * 1000;
const Kept = z.record(z.string(), z.object({ cost: z.number(), at: z.number() }));

/** The runs a person was asked about, by run id, until they start. */
export class SpendApprovals {
  readonly #file: string | undefined;
  readonly #runs = new Map<string, { cost: number; at: number }>();

  /** `file`: where they are kept across restarts (none in tests). */
  constructor(file?: string) {
    this.#file = file;
    if (file !== undefined && existsSync(file)) {
      const read = Kept.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      if (read.success) { for (const [run, kept] of Object.entries(read.data)) { this.#runs.set(run, kept); } }
    }
  }

  /** A run proposed for this cost. */
  proposed(run: string, cost: number, now = Date.now()): void {
    this.#runs.set(run, { cost, at: now });
    this.#save(now);
  }

  /** The cost the person agreed to for this run (it runs, so they did), or undefined when it was never asked about; forgets it. */
  agreed(run: string): number | undefined {
    const had = this.#runs.get(run);
    if (had === undefined) { return undefined; }
    this.#runs.delete(run);
    this.#save(Date.now());
    return had.cost;
  }

  #save(now: number): void {
    for (const [run, kept] of this.#runs) { if (now - kept.at > KEEP_FOR) { this.#runs.delete(run); } }
    if (this.#file === undefined) { return; }
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#file, JSON.stringify(Object.fromEntries(this.#runs)));
  }
}

/** What work would cost, in words that follow its name; `unpriced`: the model whose price isn't known, when it isn't the one just named. */
export function costWords(cost: number | undefined, unpriced = 'the model'): string {
  return cost === undefined ? `has a cost that isn't known (${unpriced} has no price)` : `should cost about ${formatCost(cost)}`;
}

/** The approval card for model work: what it will do, on which model, and what it should cost. */
export function spendPreview(what: string, model: RoleModel, cost: number | undefined, limit: number): ApprovalPreview {
  return {
    title: `${what}: ${cost === undefined ? 'cost not known' : `about ${formatCost(cost)}`}`,
    parts: [{ type: 'text', text: `**${what}** with ${model.name} **${costWords(cost)}**${cost === undefined ? '' : `, over the ${formatCost(limit)} an admin set for asking first`}. The document as it is now stays in its versions.` }],
    irreversible: false,
  };
}
