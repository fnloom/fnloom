/**
 * What the desktop app remembers, in `settings.json` in its own profile folder (Electron's userData, not the hub's
 * data folder): which hub it opens at start, the local hub's port and folders, the other hubs the person connected to
 * (most recently used first), and the app's own choices (launch at login, keep running in the tray).
 *
 * A file that is missing or doesn't read starts the app with defaults; it is written whole each time (to a temporary
 * file, then renamed), so a crash never leaves half a file.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { hubLabel, hubOrigin } from './hub-url.ts';

/** How many other hubs are remembered; the least recently used one goes first. */
export const MAX_HUBS = 20;

/** A hub elsewhere the person connected to. */
export const RememberedHub = z.object({
  /** Its origin (`https://hub.example.com`). */
  url: z.string(),
  /** What the person calls it; its host by default. */
  name: z.string(),
  /** When it was last opened (ms since the epoch). */
  lastUsed: z.number(),
  /** The SHA-256 fingerprint of a certificate the person chose to trust for it (a hub's own certificate authority). */
  trustedCertificate: z.string().optional(),
});
export type RememberedHub = z.infer<typeof RememberedHub>;

/** Which hub opens when the app starts. */
export const StartWith = z.union([z.literal('ask'), z.literal('local'), z.object({ hub: z.string() })]);
export type StartWith = z.infer<typeof StartWith>;

export const Settings = z.object({
  startWith: StartWith.default('ask'),
  local: z.object({
    /** The port it listened on last; kept so the address stays the same. */
    port: z.number().int().optional(),
    /** The hub's data folder; the usual one (`FNLOOM_DATA`, else `~/.fnloom`) when unset. */
    data: z.string().optional(),
    /** The folder the fs system serves; the app's default (`Documents/fnloom`) when unset. */
    root: z.string().optional(),
    /** Whether the person was asked where the fs system works (once, before the hub's first start; `first-run.ts`). */
    rootAsked: z.boolean().optional(),
    /** Whether phones and other computers on this network can reach it (it listens on every address), as `fnloom start` does. */
    network: z.boolean().default(true),
    /**
     * The Windows Firewall rule (`firewall.ts`, `FirewallChoice`): `wanted` when the installer's box was ticked and the
     * rule isn't added yet, `port` the port the app's rule lets in.
     */
    firewall: z.object({ wanted: z.boolean().optional(), port: z.number().int().optional() }).optional(),
  }).default({ network: true }),
  hubs: z.array(RememberedHub).default([]),
  launchAtLogin: z.boolean().default(false),
  /**
   * Keep this computer's hub running in the background (`background.ts`); unset until the person chose (the Windows
   * installer's page, else the start page asks once).
   */
  background: z.boolean().optional(),
  /** Closing the window keeps the app (and the local hub) running in the tray. */
  closeToTray: z.boolean().default(true),
  /** Whether the "still running in the tray" notice was shown once. */
  trayNoticeShown: z.boolean().default(false),
});
export type Settings = z.infer<typeof Settings>;

/** The settings with nothing chosen yet. */
export function defaultSettings(): Settings {
  return Settings.parse({});
}

/** Read the settings file; defaults when it is missing or doesn't read. */
export function readSettings(file: string): Settings {
  try {
    const parsed = Settings.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : defaultSettings();
  } catch {
    return defaultSettings();
  }
}

/** Write the settings file whole. */
export function writeSettings(file: string, settings: Settings): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(temporary, file);
}

/** The settings, read once and written on every change. */
export class SettingsStore {
  readonly #file: string;
  #settings: Settings;
  readonly #now: () => number;
  readonly #listeners = new Set<(settings: Settings) => void>();

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    this.#settings = readSettings(file);
  }

  get value(): Settings { return this.#settings; }

  /** Change the settings and save them. */
  update(change: (settings: Settings) => Settings): Settings {
    this.#settings = Settings.parse(change(this.#settings));
    writeSettings(this.#file, this.#settings);
    for (const listener of this.#listeners) { listener(this.#settings); }
    return this.#settings;
  }

  /** Be told of every change. */
  onChange(listener: (settings: Settings) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /**
   * Remember a hub (or mark one remembered before as used now); returns it, or undefined when the address can't be
   * a hub's. The list keeps the most recently used first and at most `MAX_HUBS`.
   */
  rememberHub(typed: string, name?: string): RememberedHub | undefined {
    const url = hubOrigin(typed);
    if (url === undefined) { return undefined; }
    const before = this.#settings.hubs.find((hub) => hub.url === url);
    const label = name?.trim();
    const hub: RememberedHub = {
      ...before,
      url,
      name: label !== undefined && label !== '' ? label : before?.name ?? hubLabel(url),
      lastUsed: this.#now(),
    };
    this.update((settings) => ({ ...settings, hubs: [hub, ...settings.hubs.filter((h) => h.url !== url)].slice(0, MAX_HUBS) }));
    return hub;
  }

  /** Forget a hub; one the app started with goes back to asking. */
  forgetHub(url: string): void {
    this.update((settings) => ({
      ...settings,
      hubs: settings.hubs.filter((hub) => hub.url !== url),
      startWith: typeof settings.startWith === 'object' && settings.startWith.hub === url ? 'ask' : settings.startWith,
    }));
  }

  /** Trust a certificate (its SHA-256 fingerprint) for a remembered hub. */
  trustCertificate(url: string, fingerprint: string): void {
    this.update((settings) => ({ ...settings, hubs: settings.hubs.map((hub) => (hub.url === url ? { ...hub, trustedCertificate: fingerprint } : hub)) }));
  }

  /** The remembered hub at an origin. */
  hub(url: string): RememberedHub | undefined {
    return this.#settings.hubs.find((hub) => hub.url === url);
  }
}
