/**
 * The approval cards of the calendar fns, the same in both systems: every change asks the person first (`approval` in
 * the contract), and its card says what it does to which event (and which occurrences), and who the service will tell:
 * the guests a change, cancellation or invitation goes to, the organizer an answer goes to, or that nobody is told.
 */
import type { ApprovalPreview, PreviewPart } from '@fnloom/core';
import type { CalendarEvent, Scope } from './shapes.ts';

/** What a card shows. */
export interface CardInput {
  /** The change in a word or two: `Delete`, `Change`, `Invite guests to`. */
  readonly action: string;
  readonly event: Pick<CalendarEvent, 'title' | 'start' | 'end' | 'allDay'> & { readonly seriesId?: string | undefined };
  /** The person's zone, to say when. */
  readonly zone: string;
  /** Which occurrences, for a repeating event. */
  readonly scope?: Scope | undefined;
  /** What changes, a line each. */
  readonly details?: readonly string[];
  /** Who the service will tell (email addresses). */
  readonly told: readonly string[];
  /** How they are told (`Google emails them a cancellation`). */
  readonly how: string;
  /** Why nobody is told, when nobody is. */
  readonly quiet?: string | undefined;
  /** Whether it can't be taken back (a delete). */
  readonly irreversible: boolean;
}

/** When an event is, in the person's zone, in words (`Mon 9 Nov 2026, 09:00–09:15`). */
export function whenText(event: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>, zone: string): string {
  const day = (text: string) => new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: event.allDay ? 'UTC' : zone }).format(new Date(event.allDay ? `${text}T00:00:00Z` : text));
  const clock = (text: string) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: zone }).format(new Date(text));
  if (Number.isNaN(Date.parse(event.start))) { return event.start; }
  if (event.allDay) { return `${day(event.start)}, all day`; }
  return Number.isNaN(Date.parse(event.end)) ? `${day(event.start)}, ${clock(event.start)}` : `${day(event.start)}, ${clock(event.start)}–${clock(event.end)}`;
}

/** Which occurrences, in words. */
export function scopeText(scope: Scope | undefined, repeating: boolean): string | undefined {
  if (!repeating) { return undefined; }
  if (scope === 'series') { return 'every occurrence of the series'; }
  if (scope === 'following') { return 'this occurrence and every later one'; }
  return 'only this occurrence';
}

/** The card. */
export function changeCard(input: CardInput): ApprovalPreview {
  const repeating = input.event.seriesId !== undefined;
  const which = scopeText(input.scope, repeating);
  const head = `**${input.action}** "${input.event.title}" (${whenText(input.event, input.zone)})${which === undefined ? '' : `: ${which}`}.`;
  const told = input.told.length > 0
    ? `**Who will be told:** ${input.told.join(', ')} (${input.how}).`
    : `**Nobody will be told**${input.quiet === undefined ? '.' : `: ${input.quiet}`}`;
  const parts: PreviewPart[] = [{ type: 'text', text: [head, ...(input.details ?? []).map((line) => `- ${line}`), told].join('\n\n') }];
  return { title: `${input.action} "${input.event.title}"`.slice(0, 200), parts, irreversible: input.irreversible };
}

/** Lower-cased addresses, for comparing. */
const key = (email: string): string => email.trim().toLowerCase();

/** Addresses in `all` that are in `some` (case aside). */
export function among(all: readonly string[], some: readonly string[]): string[] {
  const wanted = new Set(some.map(key));
  return all.filter((email) => wanted.has(key(email)));
}

/** Addresses in `all` that are not in `some` (case aside). */
export function without(all: readonly string[], some: readonly string[]): string[] {
  const unwanted = new Set(some.map(key));
  return all.filter((email) => !unwanted.has(key(email)));
}

/** A list in words: `a`, `a and b`, `a, b and c`. */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) { return items[0] ?? ''; }
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

// ─── each change fn's card, and who it tells ────────────────────────────────

/** The change fns. */
export type ChangeFn = 'create_event' | 'update_event' | 'delete_event' | 'cancel_event' | 'add_attendees' | 'remove_attendees' | 'respond_event';

/** The args of a change fn, as far as its card reads them. */
export interface ChangeArgs {
  readonly title?: string | undefined;
  readonly start?: string | undefined;
  readonly end?: string | undefined;
  readonly location?: string | undefined;
  readonly description?: string | undefined;
  readonly attendees?: readonly string[] | undefined;
  readonly recurrence?: string | undefined;
  readonly scope?: Scope | undefined;
  readonly notify?: boolean | undefined;
  readonly message?: string | undefined;
  readonly optional?: boolean | undefined;
  readonly response?: 'accept' | 'decline' | 'maybe' | undefined;
  readonly comment?: string | undefined;
}

/** How a service tells people, for the cards' words. */
export interface ServiceTelling {
  /** The service's name (`Google Calendar`). */
  readonly name: string;
  /** Whether it can make a change without telling the guests (Outlook can't, for a meeting the person organizes). */
  readonly canStayQuiet: boolean;
}

/** Whether the person organizes the event (their own event without guests counts). */
export function organizes(event: Pick<CalendarEvent, 'myResponse'>): boolean {
  return event.myResponse === undefined || event.myResponse === 'organizer';
}

/** The event's guests by email, without its organizer. */
export function guests(event: Pick<CalendarEvent, 'attendees' | 'organizer'>): string[] {
  return without(event.attendees.filter((a) => a.response !== 'organizer').map((a) => a.email), event.organizer === undefined ? [] : [event.organizer]);
}

/** Merge address lists, first spelling kept. */
function union(...lists: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Map<string, string>();
  for (const email of lists.flat()) { if (!seen.has(key(email))) { seen.set(key(email), email); } }
  return [...seen.values()];
}

/**
 * Who a change tells (as the service would with `notify` left on), for its card and its result: the guests of a
 * meeting the person organizes (the ones invited, updated, taken off or told it is cancelled), the organizer of an
 * invitation they answer, or nobody (their own copy of someone else's meeting).
 */
export function toldBy(fn: ChangeFn, args: ChangeArgs, event: CalendarEvent | undefined): string[] {
  if (args.notify === false) { return []; }
  if (fn === 'create_event') { return union(args.attendees ?? []); }
  if (event === undefined) { return []; }
  if (fn === 'respond_event') { return event.organizer === undefined || organizes(event) ? [] : [event.organizer]; }
  if (!organizes(event)) { return []; }
  const now = guests(event);
  switch (fn) {
    case 'update_event': return union(now, args.attendees ?? []);
    case 'add_attendees': return union(now, args.attendees ?? []);
    case 'remove_attendees': return now;
    case 'delete_event':
    case 'cancel_event': return now;
  }
}

/** How the told are told, in words. */
function howTold(fn: ChangeFn, service: ServiceTelling, args: ChangeArgs): string {
  switch (fn) {
    case 'create_event': return `${service.name} sends each an invitation`;
    case 'delete_event': return `${service.name} sends each a cancellation`;
    case 'cancel_event': return `${service.name} sends each a cancellation${args.message === undefined ? '' : ' with your message'}`;
    case 'add_attendees': return `the new guests get an invitation, the others an update`;
    case 'remove_attendees': return `those taken off are told they are no longer invited, the others get an update`;
    case 'respond_event': return `the organizer gets your answer${args.comment === undefined ? '' : ' and comment'}`;
    case 'update_event': return `${service.name} sends each the updated invitation`;
  }
}

/** Why nobody is told, in words. */
function whyQuiet(fn: ChangeFn, args: ChangeArgs, event: CalendarEvent | undefined): string | undefined {
  if (args.notify === false) { return fn === 'respond_event' ? 'you chose not to tell the organizer' : 'you chose not to tell the guests'; }
  if (fn === 'respond_event') { return undefined; }
  if (event !== undefined && !organizes(event)) {
    return fn === 'delete_event' ? 'it only leaves your calendar; the organizer isn\'t told (decline it to tell them)' : 'it changes only your copy of someone else\'s meeting';
  }
  return 'it has no guests';
}

/** The lines saying what an update changes. */
function changes(args: ChangeArgs): string[] {
  return [
    ...(args.title === undefined ? [] : [`Title: "${args.title}"`]),
    ...(args.start === undefined ? [] : [`Starts: ${args.start}`]),
    ...(args.end === undefined ? [] : [`Ends: ${args.end}`]),
    ...(args.location === undefined ? [] : [`Place: ${args.location}`]),
    ...(args.description === undefined ? [] : ['A new description']),
    ...(args.attendees === undefined ? [] : [`Guests: ${args.attendees.length === 0 ? 'none' : args.attendees.join(', ')}`]),
    ...(args.recurrence === undefined ? [] : [`Repeats: ${args.recurrence}`]),
  ];
}

/**
 * What would stop a change before it asks, in words, or undefined: telling nobody where the service can't stay quiet,
 * cancelling or changing the guests of someone else's meeting, answering one's own.
 */
export function changeProblem(fn: ChangeFn, args: ChangeArgs, event: CalendarEvent | undefined, service: ServiceTelling): string | undefined {
  if (event !== undefined && (fn === 'cancel_event' || fn === 'add_attendees' || fn === 'remove_attendees') && !organizes(event)) {
    return `Only the organizer${event.organizer === undefined ? '' : ` (${event.organizer})`} can ${fn === 'cancel_event' ? 'cancel this meeting; decline it with respond_event instead' : 'change its guests'}.`;
  }
  if (event !== undefined && fn === 'respond_event' && organizes(event)) { return 'This is the person\'s own meeting: there is no invitation to answer.'; }
  if (!service.canStayQuiet && args.notify === false && toldBy(fn, { ...args, notify: true }, event).length > 0 && fn !== 'respond_event') {
    return `${service.name} always tells the guests of a meeting the person organizes; it can't make this change without telling them. Leave notify out, or ask the person.`;
  }
  return undefined;
}

/** A change fn's approval card: what it does to which event and occurrences, and who will be told. */
export function cardFor(fn: ChangeFn, args: ChangeArgs, event: CalendarEvent | undefined, zone: string, service: ServiceTelling): ApprovalPreview {
  const told = toldBy(fn, args, event);
  const shown = event ?? { title: args.title ?? '(no title)', start: args.start ?? '', end: args.end ?? '', allDay: /^\d{4}-\d{2}-\d{2}$/.test(args.start ?? '') };
  const common = { event: shown, zone, scope: args.scope, told, how: howTold(fn, service, args), quiet: whyQuiet(fn, args, event) };
  switch (fn) {
    case 'create_event':
      return changeCard({ ...common, action: 'Add', details: [...(args.location === undefined ? [] : [`Place: ${args.location}`]), ...(args.recurrence === undefined ? [] : [`Repeats: ${args.recurrence}`])], irreversible: false });
    case 'update_event':
      return changeCard({ ...common, action: 'Change', details: changes(args), irreversible: false });
    case 'delete_event':
      return changeCard({ ...common, action: 'Delete', irreversible: true });
    case 'cancel_event':
      return changeCard({ ...common, action: 'Cancel', details: args.message === undefined ? [] : [`Message to the guests: "${args.message}"`], irreversible: true });
    case 'add_attendees':
      return changeCard({ ...common, action: 'Invite guests to', details: [`Invite${args.optional === true ? ' (optional)' : ''}: ${listText(args.attendees ?? [])}`], irreversible: false });
    case 'remove_attendees':
      return changeCard({ ...common, action: 'Take guests off', details: [`Take off: ${listText(args.attendees ?? [])}`], irreversible: false });
    case 'respond_event': {
      const answer = args.response === 'accept' ? 'Accept' : args.response === 'decline' ? 'Decline' : 'Answer maybe to';
      return changeCard({ ...common, action: answer, details: args.comment === undefined ? [] : [`Comment: "${args.comment}"`], irreversible: false });
    }
  }
}
