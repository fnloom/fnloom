/**
 * System packages, instances and data. A system is a folder with a `system.json` (this file's
 * `SystemPackageManifest`), a `server/` and an optional `client/`; `harness system pack` zips the built folder and the
 * hub installs the zip. The hub gives every installed instance its own state, data and cache folders outside the
 * package, so upgrades and rollbacks keep them; config lives in the hub's database, never in a file.
 */
import { z } from 'zod';
import { ConfigSecrets } from './config-secrets.ts';
import { InstanceConnect } from './connections.ts';
import { GinTypeDef } from './gin.ts';
import { ClientAssets } from './manifest.ts';
import { ActorId, ApprovalId, InstanceName, InstanceRef, Json, PairingId, QualifiedName, SystemName, Timestamp } from './primitives.ts';
import { CONTENT_HASH } from './resources.ts';
import { InstalledSystem, InstanceConfig, InstanceMode, SystemStatus } from './records/systems.ts';
import { InstanceStore, StoreDecl, StorePlacementInput } from './stores.ts';
import { InstanceRoot, MACHINE_NAME_MAX } from './records/chat-instances.ts';

/** The package format this hub reads. */
export const PACKAGE_FORMAT = 1;

/** A semantic version: `1.4.0`, `2.0.0-beta.1`. */
export const SemVer = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
export type SemVer = z.infer<typeof SemVer>;

/** File names Windows keeps for devices (with any extension); neither Windows nor git can hold a file named so. */
const RESERVED_FILE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(?:\..*)?$/i;

/** Characters Windows forbids in a file name, and control characters. */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[<>:"|?*\\\u0000-\u001f]/;

/**
 * Whether one part of a package path is a plain file or folder name: not empty, `.` or `..`, no character Windows
 * forbids, no name it reserves, and not ending in a dot or space (Windows drops those, so `main.js.` would land on
 * `main.js`).
 */
const plainPart = (part: string): boolean => part !== '' && part !== '.' && part !== '..' && !FORBIDDEN_CHARS.test(part)
  && !RESERVED_FILE.test(part) && !/[. ]$/.test(part);

/**
 * A path inside a package: relative, forward slashes, no empty, `.` or `..` part, no drive or stream colon, no
 * character or name Windows forbids, and no part ending in a dot or space, so it never leaves the folder and unpacks
 * the same everywhere.
 */
export const PackagePath = z.string().min(1).refine(
  (path) => path.split('/').every(plainPart),
  'A package path is relative, uses forward slashes and stays inside the package.',
);
export type PackagePath = z.infer<typeof PackagePath>;

/**
 * The file a package path lands on where names don't tell case apart and drop trailing dots and spaces (Windows,
 * macOS): two paths with the same key would write the same file, so a package holds only one of them.
 */
export function packagePathKey(path: string): string {
  return path.split('/').map((part) => part.replace(/[. ]+$/, '').toLowerCase()).join('/');
}

/** The extra Node permissions a system asks for in `system.json`. */
export const SystemPermissions = z.object({ childProcess: z.boolean(), workers: z.boolean() });
export type SystemPermissions = z.infer<typeof SystemPermissions>;

/**
 * `system.json`: what a system package is. The one source of truth for a system's name, version and entries; its
 * contract's name must equal `name` (`harness system build` and `serve()` check it).
 */
/**
 * Where a system belongs. `anywhere`: it works on its own or through the network (an API, a model, a store), so a hub
 * on a server can install and run it beside itself. `machine`: it works with the computer it runs on (its files,
 * programs or tools), so it belongs on a person's own computer: a hub on a server doesn't install it from the
 * marketplace, and the person runs it on their computer with `fnloom system run <name> --hub <url>`.
 */
export const RunsOn = z.enum(['anywhere', 'machine']);
export type RunsOn = z.infer<typeof RunsOn>;

export const SystemPackageManifest = z.object({
  format: z.literal(PACKAGE_FORMAT),
  name: SystemName,
  version: SemVer,
  description: z.string(),
  /** The link protocol it speaks (`LINK_PROTOCOL`); the hub refuses a package it can't talk to. */
  protocol: z.number().int().min(1),
  /**
   * The hub versions it is built for, a range (`>=0.8 <1`); `harness system build` fills it from the SDK it was built
   * with (never starting below the SDK's `SHARED_IMPORTS_HUB`, the first hub that shares every module its client
   * bundle imports from the chat). Absent for a package built before it was written. A hub outside the range still runs
   * it (the update check and the marketplace read it), so a hand-written range never locks a system out.
   */
  hub: z.string().optional(),
  server: z.object({
    /** `server/main.ts` in source, `server/main.js` once built. */
    entry: PackagePath,
    /** npm packages left out of the bundle (native addons), by version range; the installer installs these. */
    external: z.record(z.string(), z.string()).default({}),
    /** The Node versions it runs on (a semver range). */
    node: z.string().optional(),
  }),
  client: z.object({ entry: PackagePath }).optional(),
  /** `one`: a single instance named `main`. `many`: a fleet; each attached copy is an instance. */
  instances: InstanceMode.default('one'),
  /** sha-256 of every packed file, written by `pack` and checked by install (corruption, not malice). */
  files: z.record(PackagePath, z.string().regex(CONTENT_HASH)).optional(),
  /**
   * What the process may do beyond reading its bundle and writing its own folders, under Node's permission
   * model (each absent is false). The install card shows these; without them a hosted system can't start child
   * processes or workers.
   */
  permissions: SystemPermissions.partial().optional(),
  /**
   * Where it belongs (`RunsOn`): `machine` for a system that works with the computer it runs on (its files, programs
   * or tools), which a hub on a server doesn't install from the marketplace; `anywhere` (the default) otherwise.
   */
  runsOn: RunsOn.default('anywhere'),
  /** Its friendly name, for the marketplace and the Systems page (`Google Calendar` for `google-calendar`). */
  title: z.string().min(1).max(60).optional(),
  /** A square picture in the package (`marketplace/icon.png`), PNG or SVG, shown beside its listing. */
  icon: PackagePath.optional(),
  /** The marketplace categories it belongs in (`MARKETPLACE_CATEGORIES`), at most three. */
  categories: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).max(3).optional(),
  /** Words people may search for it by, at most twenty. */
  keywords: z.array(z.string().min(1).max(40)).max(20).optional(),
  /** A page about it (its repository, its docs). */
  homepage: z.url().optional(),
  /**
   * Pictures of it for its marketplace details, in the order shown (`MarketplaceScreenshot`): files in its
   * `marketplace/` folder, the config page first (`marketplace/config-desktop-light.png`, made by
   * `npm run marketplace:shots`). At most ten.
   */
  screenshots: z.array(z.object({
    /** The file in the package, under `marketplace/`: PNG, JPEG or WebP. */
    path: PackagePath,
    /** What it shows, in a few words ("Config page"). */
    title: z.string().min(1).max(80),
  })).max(10).optional(),
});
export type SystemPackageManifest = z.infer<typeof SystemPackageManifest>;

/** The marketplace's categories, the same as fnloom.com's. */
export const MARKETPLACE_CATEGORIES = ['data', 'code', 'knowledge', 'files', 'models', 'time', 'ops', 'business'] as const;

/** The file name of a package's manifest. */
export const PACKAGE_MANIFEST_FILE = 'system.json';

/** The folders the hub gives an installed instance (all outside the package). Cache is never exported. */
export const InstanceDirs = z.object({ state: z.string(), data: z.string(), cache: z.string() });
export type InstanceDirs = z.infer<typeof InstanceDirs>;

/**
 * The hub's row for one instance of a system (key `[system, instance]`): its key, what it runs, its config, its
 * status and, when the hub runs it, its process and folders. The one place each of these facts lives.
 */
/** The system instance that hosts another, and what it runs. */
export const HostedBy = z.object({
  host: InstanceRef,
  /** The source folder on the host's machine. */
  path: z.string().min(1),
  bundleHash: z.string().min(1),
  approval: ApprovalId,
});
export type HostedBy = z.infer<typeof HostedBy>;

/** Who turned an instance off for the whole hub, and when (`InstanceRecord.off`). */
export const InstanceOff = z.object({ by: ActorId, at: Timestamp });
export type InstanceOff = z.infer<typeof InstanceOff>;

export const InstanceRecord = z.object({
  system: SystemName,
  instance: InstanceName,
  /**
   * What the instance is for, as an admin described it (Admin › Systems › instance); blank reads as its machine and
   * roots (`instanceDescription`). Shown beside its name, in a chat's settings and to the agent.
   */
  description: z.string(),
  /** The machine it runs on, as its hello said (`Hello.machine`). */
  machine: z.string().max(MACHINE_NAME_MAX).optional(),
  /** The roots it served when last asked (a system that serves resources): kept so they show while it is away too. */
  roots: z.array(InstanceRoot).optional(),
  status: SystemStatus,
  /** A known instance must prove it holds the key with this fingerprint. */
  keyFingerprint: z.string(),
  publicKey: z.string(),
  version: z.string(),
  manifestHash: z.string(),
  /**
   * The client build (renderers) this instance served when an admin approved it. Kept when another instance of the
   * system sends a newer contract, so what this one made (an attachment) is still drawn by its own build.
   */
  client: ClientAssets.optional(),
  /** The hash of the hub's stored contract this instance's last contract import made (`Manifest.hash`). */
  contract: z.string().optional(),
  /** The `@fnloom/sdk` version it was built with and the link protocol it last connected with (absent before it said). */
  sdk: z.string().optional(),
  protocol: z.number().int().min(1).optional(),
  /** Its config. Absent until a valid value is set. */
  config: InstanceConfig.optional(),
  /** Set for an instance the hub installed and runs: its process. */
  installed: InstalledSystem.optional(),
  /**
   * Set for an instance another system builds and runs (installed from the chat through `fs/install_system`):
   * who hosts it, from which folder, which bundle, and the approval it was started on. The hub's admin start, stop and
   * restart for it go to the host's fns.
   */
  host: HostedBy.optional(),
  /** Set for an instance the hub installed: its state, data and cache folders. */
  dirs: InstanceDirs.optional(),
  pairedAt: Timestamp.optional(),
  pairedBy: ActorId.optional(),
  lastSeenAt: Timestamp.optional(),
  address: z.string().optional(),
  /** Build 9: how people connect to it, for an instance-scoped `connect` system (`instanceConnect` on the hub link). */
  connect: InstanceConnect.optional(),
  /**
   * Where its store lives and the last status it reported, for a system whose contract declares one (`stores.ts`).
   * Absent until the admin chose a placement or the system first reported on its store: it is with the system then.
   */
  store: InstanceStore.optional(),
  /**
   * Set while an admin has turned the instance off for the whole hub (Admin › Systems, `switchInstance`): who and when.
   * An off instance's process is stopped (the hub's own, or asked to stop over its link), its link is refused when it
   * says hello again, no call is routed to it and no chat lists it, until an admin turns it on. It stays off across
   * restarts. A chat's own instance choice (`hub/chat_instances`) is per chat; this is hub-wide.
   */
  off: InstanceOff.optional(),
});
export type InstanceRecord = z.infer<typeof InstanceRecord>;

/**
 * One instance of a system as its own fleet sees it (`fleet` on the hub link): whether it is online, its config with
 * each secret field as `SECRET_KEPT`, and the types it owns (`TypeDecl.instance`), so one instance can choose which
 * of them a request is for (a database system picking the database).
 */
export const FleetInstance = z.object({
  instance: InstanceName,
  description: z.string(),
  online: z.boolean(),
  /** Its config with secret fields as `SECRET_KEPT`; null until one is set. */
  config: Json,
  types: z.array(z.object({ name: QualifiedName, description: z.string() })),
});
export type FleetInstance = z.infer<typeof FleetInstance>;

/**
 * What a system tells the hub while it waits for pairing, so the pairing page can show it and its config form before
 * the manifest is sent (`pairingInfo` on the link).
 */
export const PairingInfo = z.object({
  pairing: PairingId,
  description: z.string(),
  instance: InstanceName,
  /** Its config type, so the page can ask for config at approval. */
  configType: GinTypeDef.optional(),
  /** Its config's secret fields, which the pairing page asks for as passwords and the hub seals. */
  configSecrets: ConfigSecrets.optional(),
  /** Its own SQL store, as its contract declares it: the pairing page asks where it should live. */
  store: StoreDecl.optional(),
});
export type PairingInfo = z.infer<typeof PairingInfo>;

/** The `export.json` inside a data export zip (beside `data/` and `config.json`). */
export const SystemDataExport = z.object({
  format: z.literal(PACKAGE_FORMAT),
  system: SystemName,
  instance: InstanceName,
  version: z.string(),
  exportedAt: Timestamp,
  exportedBy: ActorId,
  /** Whether `config.json` holds the secret fields (only when the admin asked and confirmed). */
  withSecrets: z.boolean(),
});
export type SystemDataExport = z.infer<typeof SystemDataExport>;


/** The file name of a package zip: `fs-0.2.0.zip` (what `harness system pack` writes). */
export function packageFileName(system: SystemName, version: string): string {
  return `${system}-${version}.zip`;
}

/** The file name of a data export: `fs-laptop-data.zip` (what `harness system export-data` and the hub download). */
export function dataExportFileName(ref: InstanceRef): string {
  return `${ref.system}-${ref.instance}-data.zip`;
}

/**
 * Build 9: add an instance to a fleet from the browser (`addInstance`, admins): an MCP server, an API service, a
 * Claude machine on the hub's host. The hub installs the system's bundled folder (`FNLOOM_BUNDLED_SYSTEMS`, or the
 * source of an instance it already installed) as a new instance with this config, pairs it and starts it. Only a
 * system whose `system.json` says `instances: "many"` takes one.
 */
export const AddInstance = z.object({
  system: SystemName,
  instance: InstanceName,
  description: z.string().optional(),
  /** Its config, checked against the system's config type (secret fields sealed). */
  config: Json,
  /** Where its store lives, for a system that keeps one (`stores.ts`): with the system unless given. */
  store: StorePlacementInput.optional(),
});
export type AddInstance = z.infer<typeof AddInstance>;
