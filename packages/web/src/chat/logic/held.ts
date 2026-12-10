/**
 * The systems a turn found held for review: every place the hub refuses a fn to the model says what blocks it as a
 * structured `FnBlock` (`hub/fns_load` and `hub/load` in `refused`, `hub/ctx_load` in `fnsRefused`, `hub/fns_search`
 * on each hit and `hub/fns_get` as `blocked`), and a direct call of a blocked fn (a tool, a static `run`) is kept as a
 * run settled invalid-input with that same block (`InvalidInput.blocked`). A block with code `held` means the fn's
 * system has changes (or a whole install) waiting for an admin's review. The chat shows one banner per held system on
 * that turn, from these runs alone. Pure, so it is tested alone.
 */
import { FnRefusal, NameRefusal, type FnBlock, type Json, type SystemName, type TurnId } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { z } from 'zod';
import type { RunView } from './runs.ts';

/** What blocks one name the model asked for: the hub's block, with the name. */
type Blocked = FnBlock & { readonly name: string };

/** A system the turn found held for review, with the fns of it the model was refused, in the order it met them. */
export interface HeldSystem {
  readonly system: SystemName;
  readonly fns: readonly string[];
}

/** Read the blocks out of one hub fn's result by its own result schema; a result of another shape blocks nothing. */
function reader<T>(schema: z.ZodType<T>, blocks: (result: T) => readonly Blocked[]): (result: Json) => readonly Blocked[] {
  return (result) => {
    const parsed = schema.safeParse(result);
    return parsed.success ? blocks(parsed.data) : [];
  };
}

/** The hub fns that load fns the agent asked for, and where in each result the refused ones are. */
const BLOCKS_BY_FN: ReadonlyMap<string, (result: Json) => readonly Blocked[]> = new Map([
  [hub.fns.fns_load.name, reader(z.object({ refused: z.array(FnRefusal) }), (r) => r.refused.map(({ fn, ...block }) => ({ ...block, name: fn })))],
  [hub.fns.load.name, reader(z.object({ refused: z.array(NameRefusal) }), (r) => r.refused)],
]);

/**
 * The blocks one run met trying to use a fn: a load the hub answered with refusals, by its result; a call the hub
 * refused because its fn is blocked, by its refused input's block (the fn is the run's own).
 */
export function runBlocks(run: Pick<RunView, 'fn' | 'outcome'>): readonly Blocked[] {
  const { outcome } = run;
  if (outcome?.status === 'invalid-input') return outcome.invalid.blocked === undefined ? [] : [{ ...outcome.invalid.blocked, name: run.fn }];
  const read = BLOCKS_BY_FN.get(run.fn);
  return read === undefined || outcome?.status !== 'done' ? [] : read(outcome.result);
}

/** The systems a turn's runs were refused as held for review, one entry each, in the order the runs met them. */
export function heldSystems(runs: readonly Pick<RunView, 'fn' | 'outcome'>[]): HeldSystem[] {
  const held = new Map<SystemName, Set<string>>();
  for (const block of runs.flatMap(runBlocks)) {
    if (block.code !== 'held' || block.system === undefined) { continue; }
    const fns = held.get(block.system) ?? new Set<string>();
    held.set(block.system, fns.add(block.name));
  }
  return [...held].map(([system, fns]) => ({ system, fns: [...fns] }));
}

/** What the hub says of a system now (`ChatCapabilities.systems`): whether it still waits for review. */
export interface SystemNow {
  readonly name: SystemName;
  readonly held?: boolean | undefined;
  /** What it waits on (`install:…`, `pending:…`): a dismissal holds for this alone. */
  readonly heldKey?: string | undefined;
}

/** The person's dismissed banners (`ChatViewPrefs.heldDismissed`): per system, what it waited on when dismissed. */
export type HeldDismissed = Readonly<Partial<Record<string, string>>>;

/**
 * The person dismissed this system's banner for what it waits on now. Before the capabilities are read, any dismissal
 * of the system holds (no flash of a banner they closed); a new change (another key) shows again.
 */
export function heldDismissed(system: SystemName, now: readonly SystemNow[] | undefined, dismissed: HeldDismissed | undefined): boolean {
  const key = dismissed?.[system];
  if (key === undefined) { return false; }
  if (now === undefined) { return true; }
  return (now.find((one) => one.name === system)?.heldKey ?? '') === key;
}

/** One turn's runs, for `heldBanners`. */
export interface TurnRuns {
  readonly turn: TurnId;
  readonly runs: readonly Pick<RunView, 'fn' | 'outcome'>[];
}

/**
 * The banners to show, by turn: each held system once, on the latest turn (of `turns`, oldest first) that was refused
 * it, while the hub says it still waits and the person hasn't dismissed it for what it waits on.
 */
export function heldBanners(turns: readonly TurnRuns[], now: readonly SystemNow[] | undefined, dismissed?: HeldDismissed): Map<TurnId, HeldSystem[]> {
  const latest = new Map<SystemName, { turn: TurnId; held: HeldSystem }>();
  for (const { turn, runs } of turns) {
    for (const held of heldSystems(runs)) { latest.set(held.system, { turn, held }); }
  }
  const shown = stillHeld([...latest.values()].map((one) => one.held), now).filter((held) => !heldDismissed(held.system, now, dismissed));
  const banners = new Map<TurnId, HeldSystem[]>();
  for (const held of shown) {
    const turn = latest.get(held.system)?.turn;
    if (turn !== undefined) { banners.set(turn, [...(banners.get(turn) ?? []), held]); }
  }
  return banners;
}

/**
 * The held systems of a turn that still wait for review now: once an admin approves (the hub's capabilities say
 * `held: false`, or no longer list the system), its banner goes, on every earlier turn too. Before the capabilities are
 * read (`now` undefined), or from a hub that doesn't say (`held` absent), a turn's banners stay as its runs found them.
 */
export function stillHeld(held: readonly HeldSystem[], now: readonly SystemNow[] | undefined): HeldSystem[] {
  if (now === undefined) { return [...held]; }
  const byName = new Map(now.map((system) => [system.name, system]));
  return held.filter((one) => {
    const system = byName.get(one.system);
    return system !== undefined && system.held !== false;
  });
}

/**
 * The banner's words for a held system: "database has changes waiting for review" to someone who can review them,
 * "database waits for an admin to review its changes" to anyone else.
 */
export function heldLine(held: Pick<HeldSystem, 'system'>, canReview = true): string {
  return canReview ? `${held.system} has changes waiting for review` : `${held.system} waits for an admin to review its changes`;
}

/** The words after the fns the turn was refused (the banner names them as pills): "is off until then.", "are …". */
export function heldTail(held: Pick<HeldSystem, 'fns'>): string {
  return `${held.fns.length === 1 ? 'is' : 'are'} off until then.`;
}

/** The words before the fn at `index` of `count` in a list read out: '', ', ' or ' and '. */
export function listJoin(index: number, count: number): string {
  return index === 0 ? '' : index === count - 1 ? ' and ' : ', ';
}
