/**
 * Hub MCPs as the admin pages show them: the five parts of a rule selector (systems, fns, types, context, resources)
 * with their words, reading and writing one part's entries as text, an empty rule set, a slug made from a name, the
 * connect snippets (Claude Code's `claude mcp add` and a `.mcp.json`), the words of each tool mode, the Claude system's
 * switch over the grantees and the grantees in words, how a session's credential reads, and the ready-made selections
 * systems offer (`hub/mcp-presets`) with the input that makes one under a free route. Pure, so it is tested alone.
 */
import {
  FnMatch, HubMcpInput, McpSelector, McpSlug, NameGlob, ResourceSelector, SystemName, type ActorId, type ContributionView, type GinExprDef, type HubMcpView, type McpPresetDecl, type McpRules, type McpToolMode,
} from '@fnloom/core';
import type { Outcome } from '../../ui/index.ts';

/** The parts of a selector, in the order the editor shows them. */
export const SELECTOR_PARTS = ['systems', 'fns', 'types', 'context', 'resources'] as const satisfies readonly (keyof McpSelector)[];
export type SelectorPart = (typeof SELECTOR_PARTS)[number];

/** What each part selects, and how one entry is written. */
export const SELECTOR_WORDS = {
  systems: { label: 'Systems', about: 'Whole systems: their fns, types, context and resources.', placeholder: 'A system’s name, like fs' },
  fns: { label: 'Fns', about: 'By name or glob (fs/*), or #tag.', placeholder: 'fs/read or fs/* or #read' },
  types: { label: 'Types', about: 'Named types, by name or glob.', placeholder: 'fs/Entry or fs/*' },
  context: { label: 'Context', about: 'Context items, by name or glob.', placeholder: 'fs/docs or memory/*' },
  resources: { label: 'Resources', about: 'URI prefixes, optionally on one system@instance.', placeholder: 'file:// or file:// on fs@laptop' },
} as const satisfies Record<SelectorPart, { label: string; about: string; placeholder: string }>;

/** Rules that expose nothing. */
export function emptyRules(): McpRules {
  return { include: {}, exclude: {} };
}

/** How many entries a selector has. */
export function selectorSize(selector: McpSelector): number {
  return SELECTOR_PARTS.reduce((n, part) => n + (selector[part]?.length ?? 0), 0);
}

/** One entry of a part as the editor shows it (a chip's text). */
export function entryText(part: SelectorPart, selector: McpSelector): string[] {
  switch (part) {
    case 'systems': return [...(selector.systems ?? [])];
    case 'types': return [...(selector.types ?? [])];
    case 'context': return [...(selector.context ?? [])];
    case 'fns': return (selector.fns ?? []).map(fnMatchText);
    case 'resources': return (selector.resources ?? []).map((r) => (r.system === undefined ? r.uri : `${r.uri} on ${r.system}${r.instance === undefined ? '' : `@${r.instance}`}`));
  }
}

/** A fn matcher as text: its name or glob, its tags as `#tag`, its system and kind as `system:` and `kind:`. */
function fnMatchText(match: FnMatch): string {
  return [
    match.fn, ...(match.tags ?? []).map((tag) => `#${tag}`),
    match.system === undefined ? undefined : `system:${match.system}`, match.kind === undefined ? undefined : `kind:${match.kind}`,
    match.when === undefined ? undefined : 'when its args match',
  ].filter((part) => part !== undefined).join(' ');
}

/** Read a fn matcher from text: `fs/read`, `fs/*`, `#read`, `fs/* #write`, `system:fs`. */
export function readFnMatch(text: string): Outcome<FnMatch> {
  const words = text.trim().split(/\s+/).filter((w) => w !== '');
  const tags = words.filter((w) => w.startsWith('#')).map((w) => w.slice(1)).filter((w) => w !== '');
  const system = words.find((w) => w.startsWith('system:'))?.slice('system:'.length);
  const kind = words.find((w) => w.startsWith('kind:'))?.slice('kind:'.length);
  const fn = words.find((w) => !w.startsWith('#') && !w.startsWith('system:') && !w.startsWith('kind:'));
  const parsed = FnMatch.safeParse({ ...(fn === undefined ? {} : { fn }), ...(tags.length === 0 ? {} : { tags }), ...(system === undefined ? {} : { system }), ...(kind === undefined ? {} : { kind }) });
  if (!parsed.success || words.length === 0) { return { ok: false, problem: 'Write a fn name or glob (fs/*), a #tag, or system:name.' }; }
  return { ok: true, value: parsed.data };
}

/** Read a resource selector from text: `file://` or `file:// on fs@laptop`. */
export function readResourceSelector(text: string): Outcome<ResourceSelector> {
  const match = /^(\S+)(?:\s+on\s+([a-z][a-z0-9-]*)(?:@([a-z][a-z0-9-]*))?)?$/.exec(text.trim());
  const parsed = match === null ? undefined : ResourceSelector.safeParse({ uri: match[1], ...(match[2] === undefined ? {} : { system: match[2] }), ...(match[3] === undefined ? {} : { instance: match[3] }) });
  return parsed?.success === true ? { ok: true, value: parsed.data } : { ok: false, problem: 'Write a URI prefix, optionally "on system@instance".' };
}

/** A selector with one entry added to a part, or why the text isn't one. */
export function addEntry(selector: McpSelector, part: SelectorPart, text: string): Outcome<McpSelector> {
  const trimmed = text.trim();
  if (trimmed === '') { return { ok: false, problem: 'Write something to add.' }; }
  switch (part) {
    case 'systems': {
      const parsed = SystemName.safeParse(trimmed);
      if (!parsed.success) { return { ok: false, problem: 'A system name is lowercase letters, digits and dashes.' }; }
      return { ok: true, value: { ...selector, systems: unique([...(selector.systems ?? []), parsed.data]) } };
    }
    case 'types': case 'context': {
      const parsed = NameGlob.safeParse(trimmed);
      if (!parsed.success) { return { ok: false, problem: 'Write a qualified name or glob: system/name, system/*.' }; }
      return { ok: true, value: { ...selector, [part]: unique([...(selector[part] ?? []), parsed.data]) } };
    }
    case 'fns': {
      const read = readFnMatch(trimmed);
      return read.ok ? { ok: true, value: { ...selector, fns: [...(selector.fns ?? []), read.value] } } : read;
    }
    case 'resources': {
      const read = readResourceSelector(trimmed);
      return read.ok ? { ok: true, value: { ...selector, resources: [...(selector.resources ?? []), read.value] } } : read;
    }
  }
}

/** A selector with the condition (`when`) of its fn rule at `index` set, or removed when `when` is undefined. */
export function setFnCondition(selector: McpSelector, index: number, when: GinExprDef | undefined): McpSelector {
  const fns = (selector.fns ?? []).map((match, i) => {
    if (i !== index) { return match; }
    const { when: _old, ...rest } = match;
    return when === undefined ? rest : { ...rest, when };
  });
  return { ...selector, fns };
}

/** A selector without the entry at `index` of a part (a part left empty is dropped). */
export function removeEntry(selector: McpSelector, part: SelectorPart, index: number): McpSelector {
  const list: readonly unknown[] = selector[part] ?? [];
  const kept = list.filter((_, i) => i !== index);
  const { [part]: _dropped, ...rest } = selector;
  return kept.length === 0 ? McpSelector.parse(rest) : McpSelector.parse({ ...rest, [part]: kept });
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/** A route slug made from a name: lowercase, dashes, starting with a letter (undefined when nothing is left). */
export function slugOf(name: string): McpSlug | undefined {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 64);
  const parsed = McpSlug.safeParse(slug);
  return parsed.success ? parsed.data : undefined;
}

/** What each tool mode is, in words. */
export const TOOL_MODE_WORDS = {
  each: { label: 'One tool per fn', about: 'Every exposed fn is its own MCP tool (system_fn).' },
  static: { label: 'Static toolset', about: 'find, inspect and run over the exposed fns: a small, stable tool list.' },
} as const satisfies Record<McpToolMode, { label: string; about: string }>;

/** The placeholder a snippet shows where the secret goes when it isn't known (it is shown once). */
export const SECRET_PLACEHOLDER = '<secret>';

/**
 * How to connect an MCP client: Claude Code's command line and a `.mcp.json`, each pasteable as is on another machine.
 * The MCP's address is made absolute against `origin` (the hub's address as the page reached it) when the hub gave
 * a path; an absolute one (the hub's public URL) is kept.
 */
export function connectSnippets(mcp: Pick<HubMcpView, 'slug' | 'url'>, origin: string, secret: string = SECRET_PLACEHOLDER): { readonly claude: string; readonly json: string } {
  const url = new URL(mcp.url, origin).toString();
  const header = `Authorization: Bearer ${secret}`;
  return {
    claude: `claude mcp add --transport http ${mcp.slug} ${url} --header "${header}"`,
    json: JSON.stringify({ mcpServers: { [mcp.slug]: { type: 'http', url, headers: { Authorization: `Bearer ${secret}` } } } }, null, 2),
  };
}

/** The Claude system's name, as an MCP's grantees name it. */
export const CLAUDE_SYSTEM = 'claude';

/** Whether an MCP lets the Claude system give its sessions its tools. */
export function claudeGranted(grantees: readonly string[]): boolean {
  return grantees.includes(CLAUDE_SYSTEM);
}

/** The grantees with the Claude system added or taken away (the others kept, in their order). */
export function withClaude(grantees: readonly string[], on: boolean): string[] {
  const others = grantees.filter((name) => name !== CLAUDE_SYSTEM);
  return on ? [CLAUDE_SYSTEM, ...others] : others;
}

/** The grantees other than the Claude system (the dialog's "other systems" picker). */
export function otherGrantees(grantees: readonly string[]): string[] {
  return grantees.filter((name) => name !== CLAUDE_SYSTEM);
}

/** A system's name in a sentence: the Claude system by its name, another as itself. */
function systemWords(name: string): string {
  return name === CLAUDE_SYSTEM ? 'the Claude system' : `the ${name} system`;
}

/** Names in a sentence: `a`, `a and b`, `a, b and c`. */
function listWords(names: readonly string[]): string {
  return names.length <= 1 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

/**
 * The grantees in words, for an MCP's card: which systems give their sessions its tools (each with a token of the
 * session's own), or that none does.
 */
export function granteeWords(grantees: readonly string[]): string {
  if (grantees.length === 0) { return 'No system gives its sessions these tools.'; }
  const names = [...(claudeGranted(grantees) ? [CLAUDE_SYSTEM] : []), ...otherGrantees(grantees)].map(systemWords);
  const sentence = `${listWords(names)} ${grantees.length === 1 ? 'gives its' : 'give their'} sessions these tools.`;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
}

/**
 * How an open session's credential reads on the Activity tab: the main secret, a session secret by its label, or a
 * session token a system minted (a Claude session's) by its label.
 */
export function credentialWords(label: string): { readonly name: string; readonly how: string } {
  if (label.startsWith('secret:')) { return { name: label.slice('secret:'.length), how: 'Session secret' }; }
  if (label.startsWith('token:')) { return { name: label.slice('token:'.length), how: 'Session token' }; }
  return { name: 'Main secret', how: 'The MCP’s own secret' };
}

/** A label for a new session secret, suggested from how many there are (`session 3`). */
export function suggestedSecretLabel(count: number): string {
  return `session ${String(count + 1)}`;
}

/** A ready-made MCP a system offers (a `hub/mcp-presets` entry), as Admin › Hub MCP lists it. */
export interface McpPresetView {
  readonly system: SystemName;
  readonly name: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly icon?: string | undefined;
  readonly mcp: McpPresetDecl;
}

/** The ready-made MCPs among a registry's entries: those that carry one, by label. */
export function presetsOf(entries: readonly ContributionView[]): McpPresetView[] {
  return entries.flatMap((entry): McpPresetView[] => (entry.mcp === undefined ? [] : [{
    system: entry.system, name: entry.name, label: entry.label, description: entry.description, icon: entry.icon, mcp: entry.mcp,
  }])).sort((a, b) => a.label.localeCompare(b.label) || a.system.localeCompare(b.system));
}

/** The first route not taken: the slug itself, else `slug-2`, `slug-3`, … (cut to fit the 64 a route may have). */
export function freeSlug(slug: McpSlug, taken: Iterable<string>): McpSlug {
  const used = new Set(taken);
  if (!used.has(slug)) { return slug; }
  for (let n = 2; ; n += 1) {
    const end = `-${String(n)}`;
    const next = McpSlug.parse(`${slug.slice(0, 64 - end.length).replace(/-+$/, '')}${end}`);
    if (!used.has(next)) { return next; }
  }
}

/**
 * What makes an MCP from a ready-made one in one click: its slug (a free one when taken), name, instructions, rules and
 * tool mode, run as `user` (the admin making it, as the dialog defaults), on, with no grantees or origins yet.
 */
export function presetInput(preset: McpPresetDecl, user: ActorId, taken: Iterable<string>): HubMcpInput {
  return HubMcpInput.parse({
    slug: freeSlug(preset.slug, taken), name: preset.name, instructions: preset.instructions, rules: preset.rules, toolMode: preset.toolMode,
    user, grantees: [], origins: [], enabled: true,
  });
}
