/**
 * The Setup guide and the topic tours (`docs/plans/setup-guide.md`). Two kinds of state:
 *
 * - **Facts** the hub works out each time it is asked (`GuideFacts`): whether a model answers, whether search by meaning
 *   works, the systems and their stages, context, fns, connections and chats. The guide's steps read their state from
 *   these, so a step is done because the hub is set up, not because someone clicked. Facts only an admin may see
 *   (each system, the providers, people) are left out for everyone else.
 * - **Progress** kept per person (`GuideProgress`, the actor setting `hub/guide`): steps they marked done or skipped,
 *   how far each tour got, and whether they put the first-sign-in card away.
 */
import { z } from 'zod';
import { QualifiedName, SystemName, Timestamp } from './primitives.ts';
import { SystemStatus } from './records/systems.ts';
import { SystemStage } from './grants.ts';

/** The actor setting a person's guide progress is kept under. */
export const GUIDE_SETTING = QualifiedName.parse('hub/guide');

/** The Setup guide's steps, in order. */
export const GUIDE_STEPS = ['welcome', 'systems', 'models', 'meaning', 'context', 'fns', 'connections', 'map', 'try'] as const;
export const GuideStepId = z.enum(GUIDE_STEPS);
export type GuideStepId = z.infer<typeof GuideStepId>;

/** What a person said about a step: they did it (for the steps that only explain), or they skipped it for now. */
export const GuideMark = z.enum(['done', 'skipped']);
export type GuideMark = z.infer<typeof GuideMark>;

/** A tour's id: lowercase words joined by dashes (`people`, `budgets`). */
export const GuideTourId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export type GuideTourId = z.infer<typeof GuideTourId>;

/** How far a person got in one tour. */
export const TourProgress = z.object({
  /** The furthest step they reached, from 0. */
  step: z.number().int().min(0).max(100),
  /** Whether they reached its end. */
  done: z.boolean(),
  at: Timestamp,
});
export type TourProgress = z.infer<typeof TourProgress>;

/** A person's guide progress, as kept. Everything is optional: a person who never opened the guide has `{}`. */
export const GuideProgress = z.object({
  /** Each step they marked, with when. */
  steps: z.partialRecord(GuideStepId, z.object({ mark: GuideMark, at: Timestamp })).optional(),
  /** Each tour they started, by id. */
  tours: z.record(GuideTourId, TourProgress).optional(),
  /** When they put the first-sign-in card away (Not now, or opening the guide). */
  promptDismissedAt: Timestamp.optional(),
});
export type GuideProgress = z.infer<typeof GuideProgress>;

/** Most tours a person's progress keeps (the oldest go first). */
export const MAX_GUIDE_TOURS = 50;

/** One installed system, as the guide shows it to an admin. */
export const GuideSystem = z.object({
  name: SystemName,
  description: z.string(),
  status: SystemStatus,
  /** `installed` waits for an admin's review before anyone can use it; `live` is in use. */
  stage: SystemStage.optional(),
  /** Its config is missing or invalid. */
  needsConfig: z.boolean(),
  version: z.string(),
});
export type GuideSystem = z.infer<typeof GuideSystem>;

/**
 * What the hub is set up with now, for the guide's steps. Counts are of what this person may see; the fields marked
 * admin are left out for everyone else.
 */
export const GuideFacts = z.object({
  /** Whether the person asking is an admin (they get the admin fields, and the admin steps' actions). */
  admin: z.boolean(),
  models: z.object({
    /** Some model can answer a chat: a provider is set up and lists models. */
    ready: z.boolean(),
    /** Providers set up (admins). */
    providers: z.number().int().min(0).optional(),
    /** Models the hub can use (admins). */
    models: z.number().int().min(0).optional(),
    /** An admin picked the Chat model role, rather than the hub's default (admins). */
    chatRole: z.boolean().optional(),
  }),
  meaning: z.object({
    /** Search by meaning works now. */
    ready: z.boolean(),
    /** Everything is being embedded again (a new model was chosen). */
    building: z.boolean(),
    /** Why the chosen embedding model isn't in use, when it isn't (admins). */
    problem: z.string().optional(),
    /** Embedding models connected now (admins). */
    options: z.number().int().min(0).optional(),
    /**
     * Whether a machine can run Ollama for this hub (admins, `canRunOllama` in the hub): the hub's own computer, an
     * Ollama system it already has, or a person's computer paired with it. False on a hub on a server with none (one
     * used from phones): the Search by meaning step then offers only a provider's embedding model.
     */
    machine: z.boolean().optional(),
  }),
  systems: z.object({
    /** Systems in use now (live and connected). */
    live: z.number().int().min(0),
    /** Every installed system with its stage (admins). */
    installed: z.array(GuideSystem).optional(),
    /** Systems asking to pair, waiting for an admin (admins). */
    pairing: z.number().int().min(0).optional(),
  }),
  context: z.object({
    /** Context sources on the hub. */
    sources: z.number().int().min(0),
    /** Context items this person owns (memories, items they added). */
    mine: z.number().int().min(0),
  }),
  fns: z.object({
    /** Fns the hub has. */
    total: z.number().int().min(0),
    /** Fns this person saved. */
    mine: z.number().int().min(0),
  }),
  connections: z.object({
    /** Systems this person can connect an account of their own to (a calendar, mail). */
    offered: z.number().int().min(0),
    /** Accounts this person connected. */
    connected: z.number().int().min(0),
  }),
  /** Chats this person has. */
  chats: z.number().int().min(0),
  /** People who can sign in (admins). */
  people: z.number().int().min(0).optional(),
});
export type GuideFacts = z.infer<typeof GuideFacts>;
