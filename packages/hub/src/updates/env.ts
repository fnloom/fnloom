/** The update system's tunables, as an `@ayepi/env` slice. Durations are milliseconds. */
import { env } from '@ayepi/env';
import { z } from 'zod';

export const updatesEnv = env({
  FNLOOM_BACKUPS: z.boolean().default(true).describe('Copy the hub\'s database into `<FNLOOM_DATA>/backups` before a new version changes it (SQLite). A Postgres database is backed up by the deployment instead.'),
  FNLOOM_BACKUP_KEEP: z.number().int().min(1).default(3).describe('How many of those copies to keep at least; older ones go once they are also past FNLOOM_BACKUP_DAYS.'),
  FNLOOM_BACKUP_DAYS: z.number().int().min(0).default(14).describe('Copies younger than this many days are kept even beyond FNLOOM_BACKUP_KEEP.'),
  FNLOOM_BACKUP_DIR: z.string().default('').describe('Where whole-hub backups go (`fnloom backup`, and Back up now in Settings › Updates): each is a folder `fnloom-backup-<time>`. Empty: `<FNLOOM_DATA>/backups`. A folder on another disk keeps them safe from that disk failing.'),
  FNLOOM_HUB_BACKUP_KEEP: z.number().int().min(1).default(5).describe('How many whole-hub backups the hub keeps in FNLOOM_BACKUP_DIR; it removes older ones it made after each new one.'),
  FNLOOM_HANDOVER: z.enum(['active', 'standby']).default('active').describe('`standby` starts this hub beside another on the same data (an update): it serves, but takes no work and recovers no runs until its parent activates it, once the other hub has drained and stopped.'),
  FNLOOM_HUB_LEASE: z.number().int().min(3_000).default(30_000).describe('How long a hub counts as running after it last said so. Its runs are taken over by another hub on the same data only once it has been silent this long.'),
  FNLOOM_UPDATES_URL: z.string().default('https://fnloom.com/updates/v1').describe('Where the hub looks for new versions: fnloom.com, or a mirror with the same layout (an internal web server, or a folder as file:///…). Every file is checked against the release keys the hub trusts.'),
  FNLOOM_UPDATES_KEYS: z.string().default('').describe('A JSON file of more release keys to trust (`[{ "keyId", "publicKey" }]`), for a mirror that signs its own copies after its own review.'),
  FNLOOM_UPDATE_CHECK_EVERY: z.number().int().min(60_000).default(21_600_000).describe('How often the hub checks for a new version (when Settings › Updates allows it): every 6 hours, the first check 2 minutes after it starts.'),
  FNLOOM_UPDATE_DRAIN: z.number().int().min(0).max(7_200_000).default(3_600_000).describe('How long an update lets the old version finish what it is running before it stops it anyway (runs it was running come back on the new version). At most 2 hours, the fixed limit; a release may ask for less.'),
  FNLOOM_UPDATE_HOLD: z.number().int().min(5_000).default(60_000).describe('How long a hold an installer makes on taking new work lasts unless it is renewed; an installer that stops answering lets the hub carry on after this.'),
  FNLOOM_PLATFORM: z.enum(['', 'kubernetes']).default('').describe("`kubernetes`: the hub runs in a cluster, where Helm or a GitOps pipeline starts and stops hubs; an update's installer is told what the platform must do instead of a launcher doing it."),
  FNLOOM_CONTROL_PORT: z.number().int().min(0).max(65_535).default(0).describe("A cluster's control port (8081 in the chart): the update control channel over TCP with mutual TLS, for the update Jobs. 0: off (a local socket or pipe only). Never the web port."),
  FNLOOM_CONTROL_HOST: z.string().default('0.0.0.0').describe('The address the control port listens on.'),
  FNLOOM_CONTROL_TLS_CERT: z.string().default('').describe("The control port's certificate (a PEM file), signed by FNLOOM_CONTROL_TLS_CA."),
  FNLOOM_CONTROL_TLS_KEY: z.string().default('').describe("The control port's private key (a PEM file)."),
  FNLOOM_CONTROL_TLS_CA: z.string().default('').describe("The authority (a PEM file) whose client certificates may connect to the control port: only the update Jobs' should be signed by it."),
  FNLOOM_CONTROL_PATH: z.string().default('').describe('Where this hub serves the update control channel (a socket or named pipe); the launcher sets it. Empty: a new one in `<FNLOOM_DATA>/run`.'),
  FNLOOM_LAUNCHER_CONTROL: z.string().default('').describe('The control channel of the launcher (`fnloom start` sets it); without one this hub can check for updates but not install them.'),
  FNLOOM_LISTEN_PORT: z.number().int().min(0).max(65_535).optional().describe('The port this hub listens on when it isn\'t FNLOOM_PORT: `fnloom start` keeps FNLOOM_PORT for its front door (so an update can start the new version beside the old one) and gives each hub a private port on this computer. Unset: FNLOOM_PORT.'),
  FNLOOM_DOOR_HOST: z.string().default('').describe('The address `fnloom start`\'s front door binds to (it sets it, beside FNLOOM_LISTEN_PORT): whether other devices can reach this hub, for the phone links in Settings. Empty: every address.'),
  FNLOOM_PROXY_HEADER: z.boolean().default(false).describe('Connections from this computer start with a PROXY protocol line naming the real client (`fnloom start`\'s front door sends one), and the hub uses that address for its per-address limits. Only for a hub behind that front door.'),
  FNLOOM_PROXY_KEY: z.string().default('').describe("The key the front door sends after each PROXY line (`fnloom start` sets it, from `<FNLOOM_DATA>/run/proxy.key`): only a line with it names a client, so another program on this computer can't pose as another address. Empty: PROXY lines name nobody."),
  FNLOOM_WEB_PREVIOUS: z.string().default('').describe('The web app build of the version that ran before this one (`fnloom start` sets it during an update): a window still on that app gets the files it loads later from there instead of a "not found".'),
  FNLOOM_UPDATE_PROBATION: z.number().int().min(0).max(3_600_000).default(300_000).describe('How long an update watches the new version after the old one stopped before it calls the update done (and stops keeping the old version ready to go back to).'),
});

/** The parsed update tunables. */
export type UpdatesTuning = ReturnType<typeof updatesEnv.parse>;
