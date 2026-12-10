/**
 * Asking before spending (decision `spend-ask`): a model-spending fn estimates its call first (aeye's priced estimate,
 * through the hub), and when the estimate is over the admin's `askOver` it doesn't spend: it proposes a run of itself
 * with the same args (`ctx.propose`), whose approval card shows what it will make and what it will cost, and ends saying
 * it waits. The proposed run is the one the person agreed to: `SpendApprovals` remembers its id until it starts, so it
 * runs without asking again. The ids are kept in the system's state folder too, so a restart between the ask and the
 * person's answer doesn't ask twice.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { formatCost, type ApprovalPreview } from '@fnloom/core';
import { z } from 'zod';

/** How long an agreed run is remembered while it waits for the person. */
const KEEP_FOR = 14 * 24 * 60 * 60 * 1000;

const Kept = z.record(z.string(), z.object({ cost: z.number(), at: z.number() }));

/** The runs proposed for a cost, by run id, until they start. */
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

  /** Whether this run is one the person was asked about (and so agreed to, since it runs); forgets it. */
  agreed(run: string): boolean {
    const had = this.#runs.delete(run);
    if (had) { this.#save(Date.now()); }
    return had;
  }

  #save(now: number): void {
    for (const [run, kept] of this.#runs) { if (now - kept.at > KEEP_FOR) { this.#runs.delete(run); } }
    if (this.#file === undefined) { return; }
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#file, JSON.stringify(Object.fromEntries(this.#runs)));
  }
}

/** Dollars as everywhere (`formatCost`): "$0.04", "$1.20", "<$0.0001". */
export function dollars(cost: number): string {
  return formatCost(cost);
}

/** The approval card for a spend: what it will make, on which model, and its estimated cost. */
export function spendPreview(what: string, prompt: string | undefined, estimate: { cost: number; model: string }, limit: number): ApprovalPreview {
  return {
    title: `${what}: about ${dollars(estimate.cost)}`,
    parts: [
      { type: 'text', text: `**${what}** with ${estimate.model}, estimated at **${dollars(estimate.cost)}**, over the ${dollars(limit)} an admin set for asking first.` },
      ...(prompt === undefined || prompt.trim() === '' ? [] : [{ type: 'text' as const, text: `> ${prompt.trim().slice(0, 1200).replace(/\n/g, '\n> ')}` }]),
    ],
    irreversible: false,
  };
}
