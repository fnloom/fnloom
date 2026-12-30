/**
 * A marketplace listing's details (`marketplaceDetails`): what people read before they install a system, worked out
 * from what the system ships rather than written by hand.
 *
 * - From its contract (`contract.json` in a built package): its fns by API group (`Manifest.groups`), each with what it
 *   can do: read, change or delete (`FnEffects.mode`, else the `read` tag, raised by what it changes in the hub), send
 *   (the `sends` tag), ask first (`FnDecl.approval`), and what it costs (`FnEffects.free`, `FnLimits.cost`, the model
 *   roles it needs); its record types (`TypeDecl.records`), its context source kinds, its config's fields and secrets,
 *   and the providers it signs people in to with the scopes it asks for, in words (`scopeWords`).
 * - From its package: `marketplace/README.md`, the long description (markdown, drawn safely by the web app), and the
 *   screenshots its `system.json` lists (`screenshots`, files under `marketplace/`, the config page first:
 *   `marketplace/config-desktop-light.png`).
 */
import { z } from 'zod';
import { GENERAL_GROUP } from './api-index.ts';
import { PROVIDER_LABELS, restrictedScopes, type ConnectProvider, type ProviderConnect } from './connect-providers.ts';
import { registryMode } from './fn-facts.ts';
import { isKept, strongerMode, type FnDecl, type FnMode, type Manifest } from './manifest.ts';
import { MarketplaceListingView } from './marketplace.ts';
import { ADMIN_TAG, READ_TAG, SENDS_TAG } from './primitives.ts';

/** The folder a system keeps what the marketplace shows in (its icon, its README, its screenshots). */
export const MARKETPLACE_FOLDER = 'marketplace';
/** The long description the marketplace shows (markdown). */
export const MARKETPLACE_README = `${MARKETPLACE_FOLDER}/README.md`;
/** The config page's screenshot, desktop and light (`npm run marketplace:shots` makes it). */
export const MARKETPLACE_CONFIG_SHOT = `${MARKETPLACE_FOLDER}/config-desktop-light.png`;
/** The most of a README the details carry, in characters. */
export const MAX_MARKETPLACE_README = 40_000;
/** The largest screenshot shown, in bytes. */
export const MAX_MARKETPLACE_SCREENSHOT = 600 * 1024;
/** The screenshot types, by file ending. */
export const SCREENSHOT_TYPES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

/** The kind of a screenshot's file, by its ending; undefined when it is no picture the details show. */
export function screenshotType(path: string): string | undefined {
  const ending = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return ending === undefined ? undefined : SCREENSHOT_TYPES[ending];
}

/** The kind of agent fn (`hub/llm`): it reads until its tools say otherwise. */
const AGENT_KIND = 'hub/llm';

/** What one fn can do, in the details. */
export const MarketplaceFn = z.object({
  name: z.string(),
  /** What it does: the first paragraph of its description. */
  description: z.string(),
  /** Only reads, changes (adds or edits), or deletes. */
  mode: z.enum(['read', 'write', 'delete']),
  /** It sends something to people or places beyond the person (the `sends` tag). */
  sends: z.boolean(),
  /** Every call waits for approval: the person's, or an admin's. */
  asks: z.enum(['person', 'admins']).optional(),
  /** Its own work costs nothing (`FnEffects.free`). */
  free: z.boolean(),
  /** A rough cost per call, in US dollars (`FnLimits.cost`). */
  cost: z.number().optional(),
  /** The model roles it uses (its calls cost what those models cost). */
  models: z.array(z.string()),
  /** It acts as the person, through their sign-in (`ConnectDecl.fns`). */
  asPerson: z.boolean(),
  /** An admin's fn (the `admin` tag). */
  admin: z.boolean(),
});
export type MarketplaceFn = z.infer<typeof MarketplaceFn>;

/** One API group of fns. */
export const MarketplaceFnGroup = z.object({ name: z.string(), title: z.string(), description: z.string(), fns: z.array(MarketplaceFn) });
export type MarketplaceFnGroup = z.infer<typeof MarketplaceFnGroup>;

/** One scope a sign-in asks for, with what it lets the system do in words. */
export const MarketplaceScope = z.object({ scope: z.string(), words: z.string() });
export type MarketplaceScope = z.infer<typeof MarketplaceScope>;

/** A provider a system signs people in to, and what it asks for. */
export const MarketplaceSignIn = z.object({
  provider: z.string(),
  /** The provider's name ("Google"). */
  label: z.string(),
  /** What the sign-in is for ("Calendar", a source kind's label). */
  what: z.string(),
  scopes: z.array(MarketplaceScope),
  /** The fewer scopes it asks for through fnloom Connect (fnloom.com), when they differ. */
  connectScopes: z.array(MarketplaceScope).optional(),
  /** It asks for a scope fnloom Connect never asks for: it signs in only through the hub's own app for the provider. */
  ownAppOnly: z.boolean(),
  /** A person may paste a token instead. */
  tokenPaste: z.boolean(),
});
export type MarketplaceSignIn = z.infer<typeof MarketplaceSignIn>;

/** One field of its config. */
export const MarketplaceConfigField = z.object({ name: z.string(), about: z.string(), required: z.boolean(), secret: z.boolean() });
export type MarketplaceConfigField = z.infer<typeof MarketplaceConfigField>;

/** A screenshot, ready to draw (`src` is a data URL). */
export const MarketplaceScreenshot = z.object({ title: z.string(), path: z.string(), src: z.string() });
export type MarketplaceScreenshot = z.infer<typeof MarketplaceScreenshot>;

/** What the details say about a system, from its contract and package. */
export const MarketplaceDetails = z.object({
  /** The version the details were read from. */
  version: z.string(),
  description: z.string(),
  /** The package carried its contract; without it the fns, records and sign-ins are unknown until it connects. */
  contract: z.boolean(),
  groups: z.array(MarketplaceFnGroup),
  records: z.array(z.object({ name: z.string(), description: z.string(), shape: z.enum(['table', 'value']), owner: z.enum(['shared', 'person']) })),
  sources: z.array(z.object({ kind: z.string(), label: z.string(), about: z.string() })),
  signIns: z.array(MarketplaceSignIn),
  /** How people connect when it isn't a provider sign-in: an API key form, or the system's own OAuth. */
  connect: z.object({ title: z.string(), description: z.string(), how: z.enum(['provider', 'oauth', 'form']), shared: z.boolean() }).optional(),
  config: z.object({ fields: z.array(MarketplaceConfigField), page: z.boolean() }),
  /** Other systems it needs. */
  requires: z.array(z.string()),
  /** Web hosts it reaches (`grants.network`). */
  hosts: z.array(z.string()),
  /** What it asks to do beyond its own folders: start other programs, start worker threads. */
  permissions: z.array(z.string()),
  /** Its `marketplace/README.md`, when it ships one (markdown, at most `MAX_MARKETPLACE_README` characters). */
  readme: z.string().optional(),
  screenshots: z.array(MarketplaceScreenshot),
});
export type MarketplaceDetails = z.infer<typeof MarketplaceDetails>;

/** Which listing's details: its source and name. */
export const MarketplaceDetailsRequest = z.object({ source: z.string().min(1), name: z.string().min(1).max(100) });
export type MarketplaceDetailsRequest = z.infer<typeof MarketplaceDetailsRequest>;

/** A listing with its details, or why there are none (nobody packaged it, it is locked, its package couldn't be read). */
export const MarketplaceDetailsView = z.object({
  listing: MarketplaceListingView,
  details: MarketplaceDetails.optional(),
  /** Why there are no details, in words. */
  note: z.string().optional(),
});
export type MarketplaceDetailsView = z.infer<typeof MarketplaceDetailsView>;

/** Known scopes in words, by the scope's last part (lower case) per provider. */
const SCOPE_WORDS: Readonly<Record<ConnectProvider, Readonly<Record<string, string>>>> = {
  google: {
    'calendar': 'See, change and delete events in all your calendars',
    'calendar.readonly': 'See your calendars and their events',
    'calendar.events': 'See, add, change and delete events in your calendars',
    'calendar.events.readonly': 'See the events in your calendars',
    'calendar.calendarlist.readonly': 'See the list of calendars you have',
    'calendar.events.freebusy': 'See when people you look up are free or busy',
    'calendar.freebusy': 'See when you are free or busy',
    'drive': 'See, change and delete all your Google Drive files',
    'drive.readonly': 'See and download all your Google Drive files',
    'drive.file': 'See and change only the Drive files you pick or it makes',
    'drive.metadata.readonly': 'See the names and details of your Drive files',
    'gmail.readonly': 'Read your email',
    'gmail.send': 'Send email as you',
    'gmail.modify': 'Read, label and change your email',
    'mail.google.com': 'Read, send and delete all your email',
    'userinfo.email': 'See your email address',
    'userinfo.profile': 'See your name and picture',
    'openid': 'Know which account you signed in with',
    'email': 'See your email address',
    'profile': 'See your name and picture',
  },
  microsoft: {
    'calendars.read': 'See your calendars and their events',
    'calendars.readwrite': 'See, add, change and delete events in your calendars',
    'calendars.read.shared': 'See the calendars others share with you',
    'calendars.readwrite.shared': 'See and change the calendars others share with you',
    'files.read': 'See your OneDrive files',
    'files.read.all': 'See every file you can open in OneDrive and SharePoint',
    'files.readwrite': 'See, change and delete your OneDrive files',
    'files.readwrite.all': 'See, change and delete every file you can open',
    'sites.read.all': 'See the SharePoint sites you can open',
    'mail.read': 'Read your email',
    'mail.send': 'Send email as you',
    'user.read': 'See your name and email address',
    'offline_access': 'Stay signed in until you disconnect it',
    'openid': 'Know which account you signed in with',
    'email': 'See your email address',
    'profile': 'See your name and picture',
  },
  dropbox: {
    'files.metadata.read': 'See the names and details of your Dropbox files',
    'files.content.read': 'See and download your Dropbox files',
    'files.content.write': 'Add and change your Dropbox files',
    'account_info.read': 'See your name and email address',
  },
  github: {
    'repo': 'See and change your repositories, private ones too',
    'public_repo': 'See and change your public repositories',
    'read:user': 'See your profile',
    'user:email': 'See your email addresses',
    'read:org': 'See the organizations and teams you are in',
  },
  gitlab: {
    'read_api': 'See everything you can see in GitLab, without changing it',
    'api': 'See and change everything you can in GitLab',
    'read_repository': 'See the repositories you can open',
    'read_user': 'See your profile',
  },
  zendesk: {
    'read': 'See everything you can see in Zendesk (tickets, help center articles, people), without changing it',
    'write': 'Change what you can change in Zendesk',
    'tickets:read': 'See the tickets you can see',
    'hc:read': 'See the help center articles you can see',
    'users:read': 'See people in Zendesk',
  },
};

/** What a scope lets a system do, in words: the known ones from the table, else the scope's last part. */
export function scopeWords(provider: ConnectProvider, scope: string): string {
  const trimmed = scope.trim();
  const tail = (trimmed.replace(/\/+$/, '').split('/').pop() ?? trimmed).toLowerCase();
  const known = SCOPE_WORDS[provider][tail] ?? SCOPE_WORDS[provider][trimmed.toLowerCase()];
  if (known !== undefined) return known;
  if (provider === 'google' && /^https:\/\/mail\.google\.com\/?$/i.test(trimmed)) return SCOPE_WORDS.google['mail.google.com'] ?? tail;
  return `Use "${tail}" in your ${PROVIDER_LABELS[provider]} account`;
}

/** A sign-in's view: its provider, what it is for, its scopes in words, and the fewer ones through fnloom Connect. */
export function signInOf(connect: ProviderConnect, what: string): MarketplaceSignIn {
  const words = (scopes: readonly string[]): MarketplaceScope[] => scopes.map((scope) => ({ scope, words: scopeWords(connect.provider, scope) }));
  const differs = connect.fnloomScopes !== undefined && connect.fnloomScopes.join(' ') !== connect.scopes.join(' ');
  return {
    provider: connect.provider, label: PROVIDER_LABELS[connect.provider], what, scopes: words(connect.scopes),
    ...(differs && connect.fnloomScopes !== undefined ? { connectScopes: words(connect.fnloomScopes) } : {}),
    ownAppOnly: restrictedScopes(connect.provider, connect.fnloomScopes ?? connect.scopes).length > 0,
    tokenPaste: connect.tokenPaste === true,
  };
}

/**
 * What a fn's declaration amounts to: its `effects.mode`, else read when it is tagged `read` or is an agent, else
 * write; raised by what it creates, updates or removes in the hub (but what it keeps of what it reads). The hub's
 * `fnMode` (`link/review-summary.ts`) works it out the same way.
 */
export function declaredFnMode(decl: Pick<FnDecl, 'kind' | 'tags' | 'effects'>): FnMode {
  const own = decl.effects?.mode ?? (decl.kind === AGENT_KIND || decl.tags.includes(READ_TAG) ? 'read' : 'write');
  const least = registryMode((decl.effects?.registry ?? []).filter((effect) => !isKept(effect, decl.effects?.keeps)));
  return least === undefined ? own : strongerMode(own, least);
}

/** A description's first paragraph, on one line, at most 300 characters. */
function firstParagraph(text: string): string {
  const first = (text.trim().split(/\n\s*\n/)[0] ?? '').replace(/\s+/g, ' ').trim();
  return first.length <= 300 ? first : `${first.slice(0, 299).trimEnd()}…`;
}

/** A field name in words: `tavilyKey` → `Tavily key`. */
function fieldWords(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** A config type's top-level fields (`{ name: 'obj', props }` on the wire), with whether each is required or secret. */
function configFields(config: unknown, secrets: readonly string[]): MarketplaceConfigField[] {
  if (typeof config !== 'object' || config === null) return [];
  const props: unknown = Reflect.get(config, 'props');
  if (typeof props !== 'object' || props === null) return [];
  return Object.entries(props).map(([name, prop]: [string, unknown]) => {
    const docs: unknown = typeof prop === 'object' && prop !== null ? Reflect.get(prop, 'docs') : undefined;
    const type: unknown = typeof prop === 'object' && prop !== null ? Reflect.get(prop, 'type') : undefined;
    const optional = typeof type === 'object' && type !== null && Reflect.get(type, 'name') === 'optional';
    const about = typeof docs === 'string' ? firstParagraph(docs) : '';
    return { name: fieldWords(name), about, required: !optional, secret: secrets.some((path) => path === name || path.startsWith(`${name}.`) || path.startsWith(`${name}[`)) };
  });
}

/** What the package adds beside the contract: its README, screenshots and grants as its `system.json` says. */
export interface MarketplaceExtras {
  readonly version: string;
  readonly description: string;
  readonly readme?: string | undefined;
  readonly screenshots?: readonly MarketplaceScreenshot[] | undefined;
  /** What it asks to do beyond its own folders (`system.json` `permissions`). */
  readonly permissions?: { readonly childProcess?: boolean | undefined; readonly workers?: boolean | undefined } | undefined;
}

/** A system's details, from its contract (when its package carries one) and what its package adds. */
export function marketplaceDetailsOf(contract: Manifest | undefined, extras: MarketplaceExtras): MarketplaceDetails {
  const readme = extras.readme?.trim();
  const permissions = [...(extras.permissions?.childProcess === true ? ['Start other programs'] : []), ...(extras.permissions?.workers === true ? ['Start worker threads'] : [])];
  const base = {
    version: extras.version, description: extras.description, permissions,
    ...(readme === undefined || readme === '' ? {} : { readme: readme.slice(0, MAX_MARKETPLACE_README) }),
    screenshots: [...(extras.screenshots ?? [])],
  };
  if (contract === undefined) {
    return { ...base, contract: false, groups: [], records: [], sources: [], signIns: [], config: { fields: [], page: false }, requires: [], hosts: [] };
  }
  const connectFns = contract.connect === undefined ? new Set<string>() : new Set(Object.keys(contract.connect.fns));
  const perInstance = contract.connect?.scope === 'instance' || contract.connect?.scope === 'key';
  const fnOf = (fn: FnDecl): MarketplaceFn => ({
    name: fn.name,
    description: firstParagraph(fn.description),
    mode: declaredFnMode(fn),
    sends: fn.tags.includes(SENDS_TAG),
    ...(fn.approval === undefined ? {} : { asks: fn.approval.approver === 'admins' ? 'admins' as const : 'person' as const }),
    free: fn.effects?.free === true,
    ...(fn.limits.cost === undefined ? {} : { cost: fn.limits.cost }),
    models: [...(fn.roles ?? [])],
    asPerson: connectFns.has(fn.name) || (perInstance && contract.connect !== undefined),
    admin: fn.tags.includes(ADMIN_TAG),
  });
  // the fns people and agents call: hidden ones (`visibility: none`) and a type's methods (`Type.method`) are left out
  const fns = contract.fns.filter((fn) => fn.visibility !== 'none' && !fn.name.includes('.'));
  const declared = contract.groups ?? [];
  const groups: MarketplaceFnGroup[] = declared.map((group) => ({ ...group, fns: fns.filter((fn) => fn.group === group.name).map(fnOf) }));
  const ungrouped = fns.filter((fn) => fn.group === undefined || !declared.some((group) => group.name === fn.group));
  if (ungrouped.length > 0) {
    groups.push({ name: GENERAL_GROUP, title: declared.length === 0 ? 'Fns' : 'Other fns', description: declared.length === 0 ? '' : 'Fns outside its groups.', fns: ungrouped.map(fnOf) });
  }
  const signIns: MarketplaceSignIn[] = [];
  const how = contract.connect?.how;
  if (how?.flow === 'provider') signIns.push(signInOf(how, contract.connect?.title ?? contract.name));
  const sources = Object.entries(contract.sources ?? {}).map(([kind, decl]) => ({ kind, label: decl.label, about: decl.about }));
  for (const decl of Object.values(contract.sources ?? {})) {
    if (decl.connect !== undefined) signIns.push(signInOf(decl.connect, decl.label));
  }
  return {
    ...base,
    description: extras.description === '' ? contract.description : extras.description,
    contract: true,
    groups: groups.filter((group) => group.fns.length > 0),
    records: contract.types.flatMap((type) => (type.records === undefined ? [] : [{ name: type.name, description: firstParagraph(type.description), shape: type.records.shape, owner: type.records.owner }])),
    sources,
    signIns,
    ...(contract.connect === undefined || how?.flow === 'provider' ? {} : {
      connect: { title: contract.connect.title, description: firstParagraph(contract.connect.description), how: how?.flow ?? 'form', shared: false },
    }),
    config: { fields: configFields(contract.config, contract.configSecrets ?? []), page: contract.configComponent !== undefined },
    requires: contract.requires.filter((name) => name !== 'hub'),
    hosts: [...(contract.grants?.network ?? [])],
  };
}

/** Bytes as a data URL of a type. */
export function dataUrl(bytes: Uint8Array, type: string): string {
  let binary = '';
  const step = 0x8000;
  for (let at = 0; at < bytes.length; at += step) binary += String.fromCharCode(...bytes.subarray(at, at + step));
  return `data:${type};base64,${btoa(binary)}`;
}
