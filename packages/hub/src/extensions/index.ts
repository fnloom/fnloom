/**
 * The extension contract: how a package adds to the hub without the public code knowing it exists. The hub loads the
 * packages `FNLOOM_EXTENSIONS` names at start (`load.ts`); each one's default export (or its named `extension`
 * export) is a `HubExtension`. An extension:
 *
 * - names the capabilities it can turn on (`capabilities`), and carries the public key its licenses are checked with
 *   (`license`): only capabilities a valid, unexpired license grants are turned on (`capabilities.ts`);
 * - adds or replaces modules (`modules`, `replaceModules`), its own tables in the hub's database (`tables`), store drivers, files stores, job queue backends, identity
 *   providers, model-call hooks, default models per person, audit event subscribers, metrics exporters and log transports, scheduled jobs, web API
 *   slices, HTTP routes, marketplace sources, hub fns chat calls (`hubFns`), its own settings (`env`), and a web bundle
 *   the app loads.
 *
 * Everything an extension adds goes through these points; the public code reads `Capabilities`, never which build it
 * is. `docs/extending.md` is the author's guide.
 */
import type { AnyPlugin } from '@ayepi/plugin';
import type { Logger } from '@ayepi/log';
import type { Capabilities, CapabilityName } from '@fnloom/core';
import type { EnvFieldInfo } from '@ayepi/env';
import type { HubEvents, AuditEventName } from '../bus.ts';
import type { HubModules, HubServices, ModuleBuild, ModuleContext } from '../boot/index.ts';
import type { StoreDriver } from '../store/driver.ts';
import type { ExtensionTableInfo } from '../store/extension-tables.ts';
import type { FilesBackend } from '../resources/storage.ts';
import type { QueueBackend } from '../execution/queue-backends.ts';
import type { IdentityProviderFactory } from '../api/identity-providers.ts';
import type { ModelCallHook } from '../execution/model-hooks.ts';
import type { ModelDefault } from '../execution/model-defaults.ts';
import type { KeySignIn } from '../api/key-sign-ins.ts';
import type { McpSignIn } from '../mcp/sign-ins.ts';
import type { LogTransportFactory, MetricsExporter } from '../telemetry/index.ts';
import type { ScheduledJob } from '../jobs/index.ts';
import type { SourceKindDriver } from '../sources/kinds.ts';
import type { ExtensionSystem } from './systems.ts';
import type { FileRoute } from '../api/serve.ts';
import type { MarketplaceSource } from '../marketplace/index.ts';
import type { ExtensionHubFn } from './hub-fns.ts';
import type { HubLicense } from './hub-license.ts';
import type { UpdatePolicy, UpdatePolicyHooks } from '../updates/policy.ts';

/** An env slice an extension reads (an `@ayepi/env` `env(...)`): set from the same sources as the hub's, parsed at start. */
export interface ExtensionEnv {
  set(updates: Record<string, unknown>): void;
  parse(): object;
  describe(): readonly EnvFieldInfo[];
}

/** What an extension's factories are given. */
export interface ExtensionContext {
  /** Every hub service. Read them inside methods, never while the factory runs (modules are built on first use). */
  readonly hub: HubServices;
  /** What this hub may do: check a capability before doing what it turns on. */
  readonly capabilities: Capabilities;
  /** This extension's settings: each of its `env` slices, parsed, by name. */
  readonly settings: Readonly<Record<string, object>>;
  readonly log: Logger;
  /**
   * The license an admin entered in Settings › License (kept by the hub in its data folder), if any. An extension's own
   * setting, when set, wins over it. Absent on a hub from before Settings › License.
   */
  readonly enteredLicense?: () => string | undefined;
  /** Why the license's issuer took a license back (its signed list of licenses taken back), or undefined. */
  readonly licenseRevoked?: (token: string) => string | undefined;
}

/** An extra module: built after the hub's own, its hooks run with theirs (`work`, `links`, `installed`). */
export type ExtensionModuleFactory = (context: ModuleContext & ExtensionContext) => ModuleBuild<unknown>;

/** Listeners for auditable events (`AUDIT_EVENTS`), by name. */
export type AuditListeners = { readonly [E in AuditEventName]?: (data: HubEvents[E]) => void | Promise<void> };

/** How an extension's license is found and checked. */
export interface ExtensionLicense {
  /** The Ed25519 public key licenses are signed with: 32 raw bytes in base64 or base64url, or an SPKI PEM block. */
  readonly publicKey: string;
  /**
   * The license (`fl1.<payload>.<signature>`): read from the extension's own settings, or else `entered`, the one an
   * admin entered in Settings › License; undefined when there is none. The hub refuses one its issuer took back. When
   * the license it gives ended, was refused or was taken back and one was entered, the hub also asks it with no settings
   * (`token({}, entered)`) and uses that one when it is good, so a stale setting never hides a good entered license.
   * So read the own setting without requiring the rest of the settings to parse.
   */
  readonly token: (settings: Readonly<Record<string, object>>, entered?: string) => string | undefined;
}

/** An extension. Every field but `name` and `version` is optional. */
export interface HubExtension {
  /** Its name: lower case, letters, digits and `-` (`example-audit`). */
  readonly name: string;
  readonly version: string;
  /** The capabilities it can turn on, each only when its license grants it. */
  readonly capabilities?: readonly CapabilityName[];
  /** How its license is checked. Without one, it turns nothing on (its other points still register). */
  readonly license?: ExtensionLicense;
  /** Its settings, by slice name. They never appear in the public `.env.example`; document them in the extension. */
  readonly env?: Readonly<Record<string, ExtensionEnv>>;
  /** Extra modules, by name. */
  readonly modules?: Readonly<Record<string, ExtensionModuleFactory>>;
  /** Modules of the hub's to replace (`store` too); the last extension to replace one wins, with a warning. */
  readonly replaceModules?: Partial<HubModules>;
  /**
   * Its own tables in the hub's database (`extensionTable`, `store/extension-tables.ts`): the store's `migrate()` makes
   * and upgrades them with the hub's, on every driver; read and write one with `store.extensionTable(table)`. Each must
   * name this extension; the load refuses one that doesn't.
   */
  readonly tables?: readonly ExtensionTableInfo[];
  /** Store drivers (`FNLOOM_STORE` chooses one; it needs `store.<name>` on). */
  readonly storeDrivers?: readonly StoreDriver[];
  /** Files stores (`FNLOOM_CONTENT_AT` chooses one; it needs its capability on). */
  readonly filesStores?: readonly FilesBackend[];
  /** Job queue backends (`FNLOOM_QUEUE` chooses one; it needs its capability on). */
  readonly queueBackends?: readonly QueueBackend[];
  /** Ways to sign in and be provisioned. */
  readonly identityProviders?: readonly IdentityProviderFactory[];
  /** Hooks around every model call, made once the hub is built. */
  readonly modelCallHooks?: ReadonlyArray<(context: ExtensionContext) => ModelCallHook>;
  /**
   * Default models per person (`execution/model-defaults.ts`): asked, in order, when a person's chat or run has no
   * model chosen (none on the chat, none on its agent fn), before the `chat` role. The first that answers wins.
   */
  readonly modelDefaults?: ReadonlyArray<(context: ExtensionContext) => ModelDefault>;
  /**
   * Key sign-ins (`api/key-sign-ins.ts`): long-lived keys automation calls the web API with, each sign-in taking the
   * bearer tokens with its prefix while its capability is on; a call outside a key's scopes is refused.
   */
  readonly keySignIns?: ReadonlyArray<(context: ExtensionContext) => KeySignIn>;
  /**
   * MCP sign-ins (`mcp/sign-ins.ts`): a person connects an outside AI app to a hub MCP as themselves (OAuth) rather than
   * with the MCP's secret. Each takes the bearer tokens with its prefix on `/mcp/<slug>` while its capability is on;
   * their tool calls run as that person. The OAuth pages themselves are the extension's (`routes`).
   */
  readonly mcpSignIns?: ReadonlyArray<(context: ExtensionContext) => McpSignIn>;
  /** Listeners for auditable events. */
  readonly events?: (context: ExtensionContext) => AuditListeners;
  /** Metrics exporters and log transports. */
  readonly telemetry?: {
    readonly exporters?: ReadonlyArray<(context: ExtensionContext) => MetricsExporter>;
    /** Made before the logger, from the hub's settings only. */
    readonly logTransports?: readonly LogTransportFactory[];
  };
  /** Scheduled jobs. */
  readonly jobs?: ReadonlyArray<(context: ExtensionContext) => ScheduledJob>;
  /**
   * Kinds of context source (`sources/kinds.ts`): a cloud service's listing, downloads and change feed (Google Drive,
   * SharePoint, GitHub, GitLab, Dropbox). A kind with a capability is offered only while that capability is on.
   */
  readonly sourceKinds?: ReadonlyArray<(context: ExtensionContext) => SourceKindDriver>;
  /**
   * Systems it carries (`extensions/systems.ts`): folders inside the package (absolute paths), each a system an admin
   * adds like a bundled one. The paid source systems ship this way; one whose `capability` is off is refused.
   */
  readonly systems?: readonly ExtensionSystem[];
  /** Web API slices (`@ayepi/plugin` plugins), installed after the hub's and merged into its spec and docs. */
  readonly apiSlices?: ReadonlyArray<(context: ExtensionContext) => AnyPlugin>;
  /** HTTP routes outside the web API (a `/metrics` endpoint, a webhook), tried after the hub's own. */
  readonly routes?: ReadonlyArray<(context: ExtensionContext) => FileRoute>;
  /** Places systems are found. */
  readonly marketplaceSources?: ReadonlyArray<(context: ExtensionContext) => MarketplaceSource>;
  /**
   * Fns of the hub's own `hub` system (`hub/<name>`) that chat calls, run like the hub's own: listed and described with
   * them, under the same policies, approvals, budgets and records (`hub-fns.ts`). A name the hub already has fails the load.
   */
  readonly hubFns?: readonly ExtensionHubFn[];
  /**
   * An organization's update policy (`updates/policy.ts`): locked settings, allowed versions, maintenance windows, a
   * ceiling on what installers may do, approvals and where updates come from. The hub asks it only while the
   * `updates.policy` capability is on; when several extensions give one, the last wins, with a warning.
   */
  readonly updatePolicy?: (context: ExtensionContext, hooks: UpdatePolicyHooks) => UpdatePolicy;
  /**
   * Its web bundle: `dir`, an absolute path to a folder holding only what the browser may load (the build, never the
   * package root), and `entry`, the ES module the app imports at start, a path inside it. The hub serves that folder's
   * files at `/extensions/<name>/`, never a dotfile, anything outside it, or a link that leads out of it.
   */
  readonly web?: ExtensionWeb;
}

/** Where an extension's web bundle is. */
export interface ExtensionWeb {
  readonly dir: string;
  readonly entry: string;
}

/** A loaded extension: the extension, its parsed settings and the capabilities it turned on. */
export interface LoadedExtension {
  readonly extension: HubExtension;
  readonly settings: Readonly<Record<string, object>>;
  /** The capabilities its license granted that it can turn on (none without a valid license). */
  readonly granted: readonly CapabilityName[];
  /** The license entered in Settings › License and the list of licenses taken back (`ExtensionContext`). */
  readonly licenses?: { entered(): string | undefined; revoked(token: string): string | undefined };
}

/** The extensions a hub starts with, and the capabilities they turned on. */
export interface HubExtensions {
  readonly loaded: readonly LoadedExtension[];
  readonly capabilities: Capabilities;
  /** Check the licenses again (the `license.check` job): one that expired turns its capabilities off. */
  refresh?(now: number): Promise<void>;
  /** Settings › License: the license entered, the list of licenses taken back, installed packages (`hub-license.ts`). */
  readonly license?: HubLicense;
}

