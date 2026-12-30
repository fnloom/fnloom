/**
 * Capabilities: what this hub may do, as one set every part reads (the hub, the web app and systems). Code asks "is
 * `people.manage` on?", never which build it is. The public build's set is fixed (`PERSONAL_CAPABILITIES`: one
 * person, SQLite, local files, the public marketplace); an extension turns more on only with a signed license that
 * grants them (`license.ts`, checked by the hub's extension loader).
 *
 * A capability's name is `<area>.<feature>`, lower case, dot-separated (`store.postgres`, `audit.export`). Families
 * share an area: `store.<dialect>` for each store driver, `files.<backend>` for each files store, `queue.<backend>` for
 * each job queue backend, `sso.<protocol>` for each sign-in protocol. `KNOWN_CAPABILITIES` names the ones fnloom
 * itself reads; any other well-formed name is allowed, so an extension can define its own.
 */
import { z } from 'zod';

/** A capability's name: `<area>.<feature>`, lower case, dot-separated, at least two parts. */
export const CAPABILITY_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

/** A capability's name, checked against `CAPABILITY_PATTERN`. */
export const CapabilityName = z.string().regex(CAPABILITY_PATTERN, 'a capability is <area>.<feature>, lower case and dot-separated');
export type CapabilityName = z.infer<typeof CapabilityName>;

/** The capabilities fnloom itself reads, with what each turns on. */
export const KNOWN_CAPABILITIES = {
  'people.manage': 'More than one person: inviting, editing and removing people.',
  'groups.manage': 'Groups of people.',
  'sharing.people': 'Sharing things with named people and groups.',
  'sso.oidc': 'Signing in through OpenID Connect providers.',
  'sso.saml': 'Signing in through SAML providers.',
  'scim.provision': 'People and groups provisioned by a directory (SCIM).',
  'audit.export': 'The audit log, and exporting it to security monitoring.',
  'audit.systems': 'What systems record they did (a task changed, a board member added) kept in the audit log.',
  'telemetry.export': 'Metrics, traces and logs exported to an outside collector (Prometheus-format scraping, OpenTelemetry, a log shipper).',
  'model.policy': 'Which models people and groups may use.',
  'redaction.personal': 'Personal information removed from what models see.',
  'retention.policy': 'Keeping and deleting data on a schedule.',
  'marketplace.public': 'Finding and installing systems from the public index.',
  'marketplace.private': 'A private marketplace of systems.',
  'store.sqlite': 'The hub\'s database on SQLite.',
  'store.postgres': 'The hub\'s database on Postgres.',
  'store.sqlserver': 'The hub\'s database on SQL Server.',
  'files.local': 'Content kept in local files or the hub\'s database.',
  'files.s3': 'Content kept in S3-compatible storage.',
  'queue.store': 'Jobs queued in the hub\'s own database.',
  'queue.shared': 'Jobs queued in a store several hubs share (Redis, SQS, Postgres).',
  'executors.remote': 'Task executors that run on other hubs.',
  'updates.policy': 'An organization\'s update policy: versions allowed, maintenance windows, approvals and locked settings.',
} as const satisfies Readonly<Record<string, string>>;

/** A capability fnloom itself reads. */
export type KnownCapability = keyof typeof KNOWN_CAPABILITIES;

/** The public build's capabilities: one person on SQLite with local files and the public marketplace. */
export const PERSONAL_CAPABILITIES: readonly KnownCapability[] = ['store.sqlite', 'files.local', 'queue.store', 'marketplace.public'];

/** How many people the public build is for. */
export const PERSONAL_SEATS = 1;

/** Something an admin should see about the capabilities: a license that expired or failed its check. */
export const CapabilityNotice = z.object({
  level: z.enum(['info', 'warning', 'error']),
  /** The extension it is about; absent for the hub's own (a one-person hub that has other people). */
  extension: z.string().optional(),
  /** What happened, in plain words. */
  text: z.string(),
});
export type CapabilityNotice = z.infer<typeof CapabilityNotice>;

/** The capabilities on this hub, as the web app and systems are told them. */
export const CapabilitiesView = z.object({
  capabilities: z.array(CapabilityName),
  seats: z.number().int().min(1),
  notices: z.array(CapabilityNotice),
});
export type CapabilitiesView = z.infer<typeof CapabilitiesView>;

/** What this hub may do. Every part reads this; nothing asks which build it is. */
export interface Capabilities {
  /** Whether a capability is on. */
  has(name: CapabilityName): boolean;
  /** Every capability that is on, sorted. */
  list(): readonly CapabilityName[];
  /** How many people this hub is for. */
  readonly seats: number;
  /** What an admin should see (a banner): licenses that expired or failed their check. */
  notices(): readonly CapabilityNotice[];
  /** The whole set, for the web app and systems. */
  view(): CapabilitiesView;
}

/** A fixed set of capabilities. */
export class CapabilitySet implements Capabilities {
  readonly seats: number;
  readonly #names: ReadonlySet<CapabilityName>;
  readonly #notices: readonly CapabilityNotice[];

  constructor(names: Iterable<CapabilityName>, seats: number = PERSONAL_SEATS, notices: readonly CapabilityNotice[] = []) {
    this.#names = new Set([...names].map((name) => CapabilityName.parse(name)));
    this.seats = Math.max(1, Math.floor(seats));
    this.#notices = notices;
  }

  has(name: CapabilityName): boolean {
    return this.#names.has(name);
  }

  list(): readonly CapabilityName[] {
    return [...this.#names].sort();
  }

  notices(): readonly CapabilityNotice[] {
    return [...this.#notices];
  }

  view(): CapabilitiesView {
    return { capabilities: [...this.list()], seats: this.seats, notices: [...this.#notices] };
  }
}

/** The public build's capabilities. */
export function personalCapabilities(): Capabilities {
  return new CapabilitySet(PERSONAL_CAPABILITIES, PERSONAL_SEATS);
}

/**
 * An extension the hub loaded, as the web app sees it (`GET /api/extensions`): its name and version, the URL of its
 * web bundle (an ES module the hub serves from the extension's package) when it has one, and the capabilities its
 * license turned on.
 */
export const ExtensionView = z.object({
  name: z.string(),
  version: z.string(),
  webBundle: z.string().optional(),
  capabilities: z.array(CapabilityName),
});
export type ExtensionView = z.infer<typeof ExtensionView>;

/**
 * A read-only view of some capabilities: only `has`, `list`, `seats`, `notices` and `view`, whatever the object behind
 * it can do besides (the loader's, which can check licenses again). What extensions and modules are given.
 */
export function readOnlyCapabilities(source: Capabilities): Capabilities {
  return Object.freeze({
    has: (name: CapabilityName) => source.has(name),
    list: () => [...source.list()],
    get seats() { return source.seats; },
    notices: () => [...source.notices()],
    view: () => source.view(),
  });
}
