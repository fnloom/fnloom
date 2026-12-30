/**
 * Source kinds: what each kind of context source is, who lists its files, and (for kinds the hub lists itself) how
 * to list and read them. The built-in kinds are `zip` (the hub lists an uploaded archive), `files` and `local-folder`
 * (the browser lists and uploads). Cloud kinds (Google Drive, SharePoint, GitHub, GitLab, Dropbox) plug in here through
 * an extension's `sourceKinds` (`SourceKindDriver`): their listing reads the service's file list or change feed from the
 * source's cursor, their reads download a file, and `watch` (live sync) subscribes to the service's change feed. Until a
 * driver for a kind is registered, the add-source picker shows the kind as not available, with why.
 */
import JSZip from 'jszip';
import {
  detectMime, normalSourcePath, type ActorId, type CapabilityName, type ContentRef, type ContextSourceRecord, type ListedFile, type ProviderConnect, type SourceFileRecord, type SourceKind, type SourceKindInfo,
  type SourceLocationField, type SourceScheduleMode, type SourceStartRules, type SystemName,
} from '@fnloom/core';
import type { SystemSourceKinds } from './system-kinds.ts';

/** One page of a hub-listed source's files, and the change token to start from next time (cloud kinds). */
export interface SourceListingPage {
  readonly files: readonly ListedFile[];
  readonly cursor?: string;
}

/** A source opened for one sync: its listing, its files' bytes, and (cloud kinds) the cursor to keep. */
export interface SourceSession {
  /** Every file and folder, page by page (an incremental listing when the driver was given a cursor it accepts). */
  list(signal: AbortSignal): AsyncIterable<SourceListingPage> | Iterable<SourceListingPage>;
  /** A file's bytes. */
  read(file: Pick<SourceFileRecord, 'path' | 'externalId'>, signal: AbortSignal): Promise<{ readonly bytes: Uint8Array; readonly mime: string }>;
  /** Whether the listing was incremental (only changes): a full listing marks what it didn't list as gone. */
  readonly incremental?: boolean;
  close?(): Promise<void>;
}

/** What opening a session is given: the upload (a zip), the source's cursor (cloud kinds), and the content store. */
export interface SourceOpenInput {
  readonly upload?: ContentRef | undefined;
  readonly cursor?: string | undefined;
  readonly read: (ref: ContentRef) => Promise<Uint8Array>;
  /**
   * The most bytes one file may be (the source's limit or the hub's, the smaller): a read stops as soon as a file
   * passes it, so a file never takes more memory than that, whatever its listing said.
   */
  readonly maxBytes: number;
  /** The most bytes all of one session's reads may add up to (a zip's whole uncompressed size). */
  readonly maxTotalBytes: number;
}

/** A read that stopped because a file, or all of a session's files, passed a limit. */
export class TooLarge extends Error {}

/**
 * A kind of source. `listing: 'client'` kinds (a local folder, picked files) are listed by the browser and need no
 * `open`; `listing: 'hub'` kinds open a session the hub lists and reads.
 */
export interface SourceKindDriver {
  readonly kind: SourceKind;
  readonly label: string;
  readonly about: string;
  readonly listing: 'client' | 'hub';
  readonly schedules: readonly SourceScheduleMode[];
  /** A capability the hub must have on for this kind (an edition's); none: every hub. */
  readonly capability?: CapabilityName;
  /** The system that offers it (manifest `sources`); absent: built in or an extension's. */
  readonly system?: SystemName;
  /** Its own icon in the picker. */
  readonly icon?: string;
  /** How its sources sign in (the wizard's Connect step: the provider and scopes, and whether a pasted token will do). */
  readonly connect?: ProviderConnect;
  /** What the wizard asks for, in order (each goes in the source's `location`). */
  readonly location?: readonly SourceLocationField[];
  /** Its sources each use one instance of its system (`location.instance`). */
  readonly perInstance?: boolean;
  /** The file rules a new source of it starts with in the wizard. */
  readonly startRules?: SourceStartRules;
  /**
   * Whether a person may add or point a source of this kind at a location (an instance they may use, folders under roots
   * they may see): undefined when they may, else why not, in words.
   */
  allows?(location: Readonly<Record<string, string>>, who: { readonly actor: ActorId; readonly admin?: boolean | undefined }): Promise<string | undefined>;
  /** Open the source for a sync (hub-listed kinds). */
  open?(source: ContextSourceRecord, input: SourceOpenInput, signal: AbortSignal): Promise<SourceSession>;
  /** Live sync: watch the service's change feed and call `changed` on a change; returns the stop. */
  watch?(source: ContextSourceRecord, changed: () => void): () => void;
}

/** What a kind without a driver says in the picker. */
const LATER: Readonly<Partial<Record<SourceKind, { readonly label: string; readonly about: string; readonly why: string }>>> = {
  'google-drive': { label: 'Google Drive', about: 'A Drive folder, kept in step through its change feed.', why: 'Coming in a later build, for Pro and Enterprise.' },
  sharepoint: { label: 'SharePoint', about: 'A SharePoint library or OneDrive folder.', why: 'Coming in a later build, for Enterprise.' },
  github: { label: 'GitHub', about: 'A repository\'s files at a branch, updated on every push.', why: 'Coming in a later build, for Enterprise.' },
  gitlab: { label: 'GitLab', about: 'A repository\'s files at a branch, updated on every push.', why: 'Coming in a later build, for Enterprise.' },
  dropbox: { label: 'Dropbox', about: 'A Dropbox folder, kept in step through its change feed.', why: 'Coming in a later build, for Pro and Enterprise.' },
  zendesk: { label: 'Zendesk', about: 'Help center articles and tickets, kept in step through Zendesk\'s incremental exports.', why: 'Add the Zendesk system (fnloom Enterprise) to keep Zendesk as context.' },
  fs: { label: 'Folders on a machine', about: 'Folders an fs instance serves, kept in step as their files change.', why: 'Connect the fs system to sync folders from a machine.' },
};

/** A zip upload: the hub reads its entries, then imports the ones decided in. */
export const ZIP_KIND: SourceKindDriver = {
  kind: 'zip', label: 'Zip file', about: 'Upload a .zip; upload it again to bring the source up to date.', listing: 'hub', schedules: ['manual'],
  async open(_source, input) {
    if (input.upload === undefined) throw new Error('A zip source syncs from an uploaded .zip file; upload one.');
    const zip = await JSZip.loadAsync(await input.read(input.upload));
    const entries = Object.values(zip.files);
    // each file entry by its path, once (a later entry with the same path wins, as when the zip is unpacked)
    const byPath = new Map<string, JSZip.JSZipObject>();
    for (const entry of entries) {
      const path = entry.dir ? undefined : normalSourcePath(entry.name);
      if (path !== undefined) byPath.set(path, entry);
    }
    let total = 0;
    return {
      // every entry once, folders too (a folder may be decided for everything under it); paths that climb out are dropped
      *list() {
        const files: ListedFile[] = [];
        for (const entry of entries) {
          const path = normalSourcePath(entry.name);
          if (path === undefined) continue;
          // jszip keeps the size it read in its private data; a folder has none. The zip says it, so it is only a guide:
          // reading counts the real bytes
          const size = entry.dir ? 0 : sizeOf(entry);
          files.push({ path, ...(entry.dir ? { dir: true } : {}), size, modified: entry.date.getTime() });
        }
        for (let i = 0; i < files.length; i += 1000) yield { files: files.slice(i, i + 1000) };
      },
      async read(file, signal) {
        const entry = byPath.get(file.path);
        if (entry === undefined) throw new Error(`${file.path} is not in the zip`);
        const bytes = await inflateCapped(entry, input.maxBytes, input.maxTotalBytes - total, signal, (more) => { total += more; });
        return { bytes, mime: detectMime(bytes, file.path) };
      },
    };
  },
};

/**
 * An entry's bytes, inflated a piece at a time and counted as they come: past `max` (the file's limit) or `left` (what
 * the zip may still unpack in all) it stops at once, so a small zip that unpacks to gigabytes never fills memory.
 */
export async function inflateCapped(entry: JSZip.JSZipObject, max: number, left: number, signal: AbortSignal | undefined, counted: (bytes: number) => void): Promise<Uint8Array> {
  signal?.throwIfAborted();
  // jszip's own stream of the entry's bytes, a piece at a time (its typings leave it out)
  const internal: unknown = Reflect.get(entry, 'internalStream');
  if (typeof internal !== 'function') throw new Error('This zip reader cannot read an entry a piece at a time.');
  const stream: unknown = Reflect.apply(internal, entry, ['uint8array']);
  if (!isStreamHelper(stream)) throw new Error('This zip reader cannot read an entry a piece at a time.');
  const parts: Uint8Array[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const stop = (error: Error): void => {
      if (done) return;
      done = true;
      // nothing more is inflated once it is paused
      stream.pause();
      signal?.removeEventListener('abort', aborted);
      reject(error);
    };
    const aborted = (): void => { stop(signal?.reason instanceof Error ? signal.reason : new Error('The read was stopped.')); };
    signal?.addEventListener('abort', aborted, { once: true });
    stream
      .on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        counted(chunk.length);
        if (size > max) { stop(new TooLarge('Larger than the source takes.')); return; }
        if (size > left) { stop(new TooLarge('The zip unpacks to more than the hub takes from one zip.')); return; }
        parts.push(chunk);
      })
      .on('error', (error) => { stop(error); })
      .on('end', () => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', aborted);
        resolve();
      })
      .resume();
  });
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** Whether a value is jszip's stream helper. */
function isStreamHelper(value: unknown): value is JSZip.JSZipStreamHelper<Uint8Array> {
  return typeof value === 'object' && value !== null && 'on' in value && 'resume' in value && 'pause' in value;
}

/** An entry's uncompressed size, from what jszip read of its header (0 when it doesn't say). */
function sizeOf(entry: JSZip.JSZipObject): number {
  const data: unknown = Reflect.get(entry, '_data');
  const size: unknown = typeof data === 'object' && data !== null ? Reflect.get(data, 'uncompressedSize') : undefined;
  return typeof size === 'number' && Number.isFinite(size) ? size : 0;
}

/** Files picked in the browser: it lists them and uploads the ones decided in. */
export const FILES_KIND: SourceKindDriver = {
  kind: 'files', label: 'Files', about: 'Pick files in the browser; pick them again to bring the source up to date.', listing: 'client', schedules: ['manual'],
};

/** A folder on the person's computer, walked by the browser (the tab stays open while it syncs). */
export const LOCAL_FOLDER_KIND: SourceKindDriver = {
  kind: 'local-folder', label: 'Folder on this computer', about: 'Pick a folder; the browser walks it and uploads only the files decided in. Keep the tab open while it syncs.',
  listing: 'client', schedules: ['manual', 'periodic'],
};

/** The kinds a hub has: the built-in ones and those extensions add. */
export class SourceKinds {
  readonly #drivers = new Map<SourceKind, SourceKindDriver>();
  readonly #has: (capability: CapabilityName) => boolean;
  #systems: SystemSourceKinds | undefined;

  constructor(has: (capability: CapabilityName) => boolean = () => true, drivers: readonly SourceKindDriver[] = [ZIP_KIND, FILES_KIND, LOCAL_FOLDER_KIND]) {
    this.#has = has;
    for (const driver of drivers) this.add(driver);
  }

  /** Add a kind's driver (an extension's cloud kind); the last one added for a kind wins. */
  add(driver: SourceKindDriver): void {
    this.#drivers.set(driver.kind, driver);
  }

  /** The kinds systems offer (manifest `sources`): used for a kind no built-in or extension driver has. */
  useSystems(systems: SystemSourceKinds): void {
    this.#systems = systems;
  }

  /** The kinds systems offer, when set. */
  get systems(): SystemSourceKinds | undefined {
    return this.#systems;
  }

  /** A kind's driver, whether or not this hub can use it now: an extension's or built-in one first, else a system's. */
  #driver(kind: SourceKind): SourceKindDriver | undefined {
    return this.#drivers.get(kind) ?? this.#systems?.driver(kind);
  }

  /** A kind's driver when this hub can use it now. */
  get(kind: SourceKind): SourceKindDriver | undefined {
    const driver = this.#driver(kind);
    if (driver === undefined || (driver.capability !== undefined && !this.#has(driver.capability))) return undefined;
    return driver;
  }

  /** Every kind as the picker shows it, in build order. */
  list(order: readonly SourceKind[]): SourceKindInfo[] {
    return order.map((kind): SourceKindInfo => {
      const driver = this.#driver(kind);
      if (driver === undefined) {
        const later = LATER[kind];
        return { kind, label: later?.label ?? kind, about: later?.about ?? '', listing: 'hub', schedules: ['manual', 'periodic', 'live'], available: false, unavailable: later?.why ?? 'Not on this hub.' };
      }
      const on = driver.capability === undefined || this.#has(driver.capability);
      return {
        kind, label: driver.label, about: driver.about, listing: driver.listing, schedules: [...driver.schedules], available: on,
        ...(on ? {} : { unavailable: 'This hub\'s edition doesn\'t include it.' }),
        ...(driver.system === undefined ? {} : { system: driver.system }),
        ...(driver.icon === undefined ? {} : { icon: driver.icon }),
        ...(driver.connect === undefined ? {} : { connect: driver.connect }),
        ...(driver.location === undefined ? {} : { location: [...driver.location] }),
        ...(driver.perInstance === true ? { perInstance: true } : {}),
        ...(driver.startRules === undefined ? {} : { startRules: driver.startRules }),
      };
    });
  }
}
