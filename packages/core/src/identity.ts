/**
 * The hub's display name (build 8): the name people see everywhere the app names itself (the brand, the sign-in and
 * setup page, the tab title, the install name, the version line, notification titles). It comes from the admin's
 * setting (the hub option `HUB_NAME_OPTION`) when one is set, else the env setting `FNLOOM_NAME`, else
 * `DEFAULT_HUB_NAME`. Code names (packages, the `harness` CLI, env prefixes, storage keys) never change.
 */
import { z } from 'zod';

/** The name when neither the setting nor the env names one. */
export const DEFAULT_HUB_NAME = 'fnloom';

/** The hub option the admin's choice is stored under. */
export const HUB_NAME_OPTION = 'hub.name';

/** A display name: one short line of text. */
export const HubDisplayName = z.string().trim().min(1).max(40).refine((name) => !/[\r\n]/.test(name), { message: 'One line only.' });
export type HubDisplayName = z.infer<typeof HubDisplayName>;

/** Where the name in use came from. */
export const HubNameSource = z.enum(['setting', 'env', 'default']);
export type HubNameSource = z.infer<typeof HubNameSource>;

/** The hub as people see it: its display name, where that came from, and its version. */
export const HubIdentity = z.object({ name: HubDisplayName, source: HubNameSource, version: z.string() });
export type HubIdentity = z.infer<typeof HubIdentity>;

/** The admin sets the name, or clears the setting (`null`) to go back to the env's or the default. */
export const SetHubName = z.object({ name: HubDisplayName.nullable() });
export type SetHubName = z.infer<typeof SetHubName>;

/** The name in use: the setting's, else the env's, else the default. */
export function hubNameOf(setting: string | undefined, env: string | undefined): { readonly name: HubDisplayName; readonly source: HubNameSource } {
  const stored = HubDisplayName.safeParse(setting);
  if (stored.success) { return { name: stored.data, source: 'setting' }; }
  const fromEnv = HubDisplayName.safeParse(env);
  if (fromEnv.success) { return { name: fromEnv.data, source: 'env' }; }
  return { name: DEFAULT_HUB_NAME, source: 'default' };
}

/**
 * The hub's default time zone: for a person whose browser hasn't reported theirs yet, and for work with no person
 * behind it (a system's own runs, update quiet hours). The admin's setting (the hub option `HUB_TIME_ZONE_OPTION`,
 * Settings › Hub) wins; else the env setting `FNLOOM_TIME_ZONE`; else the machine's zone. A person's own zone always
 * wins over all three for their own work.
 */
export const HUB_TIME_ZONE_OPTION = 'hub.timeZone';

/** An IANA time zone name as an admin sets it (the hub refuses one it doesn't know). */
export const IanaZone = z.string().trim().min(1).max(64);
export type IanaZone = z.infer<typeof IanaZone>;

/** Where the hub's zone in use came from. */
export const HubTimeZoneSource = z.enum(['setting', 'env', 'machine']);
export type HubTimeZoneSource = z.infer<typeof HubTimeZoneSource>;

/** The hub's default zone: the one in use and where it came from, with the env's and the machine's for the card. */
export const HubTimeZoneView = z.object({
  timeZone: z.string(),
  source: HubTimeZoneSource,
  /** `FNLOOM_TIME_ZONE`, when set. */
  env: z.string().optional(),
  /** The machine's own zone. */
  machine: z.string(),
});
export type HubTimeZoneView = z.infer<typeof HubTimeZoneView>;

/** The admin sets the zone, or clears the setting (`null`) to go back to `FNLOOM_TIME_ZONE` or the machine's. */
export const SetHubTimeZone = z.object({ timeZone: IanaZone.nullable() });
export type SetHubTimeZone = z.infer<typeof SetHubTimeZone>;
