/**
 * A fake Google for tests: one account, its calendars and events in memory, codes and tokens it issued (an access
 * token can be made to expire, a refresh token revoked), and every call recorded with whether guests were told
 * (`sendUpdates`). Series (`recurrence`, an RRULE) are expanded into occurrences as `singleEvents=true` does, each with
 * its own id (`<series>_<yyyymmdd>`), `recurringEventId` and `originalStartTime`; an occurrence can be changed or
 * deleted alone. Other people's free/busy (`freebusy.query`) comes from `people`. Used by the `*.test.ts` files only.
 */
import { parseRule, ruleDates, ruleLine, untilInstant } from '@fnloom/calendar-kit/rrule';
import { addDays, isoIn } from '@fnloom/calendar-kit/zones';
import { SyncExpired } from '@fnloom/sdk/server/sync';
import { GoogleProblem, type Account, type ChangesPage, type ChangesQuery, type EventQuery, type EventWrite, type FreeBusyAnswer, type GoogleApi, type GoogleCalendarEntry, type GoogleEvent, type OAuthClient, type SendUpdates, type TokenAnswer } from './google.ts';

/** The fake account's email. */
export const FAKE_ACCOUNT: Account = { email: 'tess@example.com', name: 'Tess Tester' };

/** A series' changed occurrences and deleted ones, by date. */
interface SeriesState {
  readonly exceptions: Map<string, Partial<GoogleEvent>>;
  readonly cancelled: Set<string>;
}

/** `GoogleApi` in memory. */
export class FakeGoogleApi implements GoogleApi {
  readonly calls: string[] = [];
  readonly stored = new Map<string, GoogleEvent[]>([['primary', []], ['work', []]]);
  readonly live = new Set<string>();
  readonly refreshTokens = new Set<string>();
  /** Other people's busy times by email; one missing is a calendar Google can't see. */
  readonly people = new Map<string, Array<{ start: string; end: string }>>();
  /** Whether the code exchange grants a refresh token. */
  grantRefresh = true;
  readonly #series = new Map<string, SeriesState>();
  #issued = 0;
  #ids = 0;
  /** Each sync token's window and what it held then. */
  readonly #syncTokens = new Map<string, { window: { timeMin?: string; timeMax?: string }; events: Map<string, string> }>();
  #tokens = 0;

  /** Put an event straight in a calendar (someone else's meeting, a series); gives it back with its id. */
  add(calendar: string, event: Omit<GoogleEvent, 'id'>): GoogleEvent {
    const made: GoogleEvent = { ...event, id: `evt${(this.#ids += 1)}`, status: event.status ?? 'confirmed' };
    this.#calendar(calendar).push(made);
    return made;
  }

  authUrl(client: OAuthClient, redirect: string, state: string): string {
    return `https://accounts.example/auth?client_id=${client.clientId}&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`;
  }

  exchange(_client: OAuthClient, code: string): Promise<TokenAnswer> {
    this.calls.push(`exchange ${code}`);
    if (code !== 'good-code') { return Promise.reject(new GoogleProblem('invalid', 'Bad code.')); }
    const refresh = `refresh-${(this.#issued += 1)}`;
    if (this.grantRefresh) { this.refreshTokens.add(refresh); }
    return Promise.resolve({ ...this.#access(), ...(this.grantRefresh ? { refresh_token: refresh } : {}) });
  }

  refresh(_client: OAuthClient, refreshToken: string): Promise<TokenAnswer> {
    this.calls.push('refresh');
    if (!this.refreshTokens.has(refreshToken)) { return Promise.reject(new GoogleProblem('expired', 'Google no longer accepts this connection; connect your calendar again.')); }
    return Promise.resolve(this.#access());
  }

  revoke(token: string): Promise<void> {
    this.calls.push(`revoke ${token}`);
    this.refreshTokens.delete(token);
    return Promise.resolve();
  }

  account(accessToken: string): Promise<Account> {
    return this.#authorized(accessToken, () => FAKE_ACCOUNT);
  }

  calendars(accessToken: string): Promise<GoogleCalendarEntry[]> {
    return this.#authorized(accessToken, () => [
      { id: 'primary', summary: FAKE_ACCOUNT.email, primary: true, backgroundColor: '#9fe1e7', timeZone: 'America/New_York' },
      { id: 'work', summary: 'Work' },
    ]);
  }

  events(accessToken: string, calendar: string, query: EventQuery): Promise<{ items: GoogleEvent[]; more: boolean }> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`events ${calendar}${query.q === undefined ? '' : ` q=${query.q}`}`);
      const matching = this.#expanded(calendar, query)
        .filter((event) => query.q === undefined || JSON.stringify(event).toLowerCase().includes(query.q.toLowerCase()));
      return { items: matching.slice(0, query.maxResults), more: matching.length > query.maxResults };
    });
  }

  instances(accessToken: string, calendar: string, id: string, query: EventQuery): Promise<{ items: GoogleEvent[]; more: boolean }> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`instances ${calendar} ${id}`);
      const matching = this.#expanded(calendar, query).filter((event) => event.recurringEventId === id);
      return { items: matching.slice(0, query.maxResults), more: matching.length > query.maxResults };
    });
  }

  event(accessToken: string, calendar: string, id: string): Promise<GoogleEvent> {
    return this.#authorized(accessToken, () => this.#find(calendar, id).event);
  }

  insert(accessToken: string, calendar: string, event: EventWrite, sendUpdates: SendUpdates): Promise<GoogleEvent> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`insert ${calendar} send=${sendUpdates}`);
      if (event.recurrence !== undefined) { parseRule(ruleLine(event.recurrence) ?? ''); }
      const made: GoogleEvent = { ...event, id: `evt${(this.#ids += 1)}`, status: 'confirmed', htmlLink: 'https://calendar.example/e', organizer: { email: FAKE_ACCOUNT.email, self: true } };
      this.#calendar(calendar).push(made);
      return made;
    });
  }

  patch(accessToken: string, calendar: string, id: string, changes: EventWrite, sendUpdates: SendUpdates): Promise<GoogleEvent> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`patch ${calendar} ${id} send=${sendUpdates}`);
      const found = this.#find(calendar, id);
      if (found.date === undefined) {
        Object.assign(found.stored, changes);
      } else {
        const state = this.#state(found.stored.id);
        state.exceptions.set(found.date, { ...state.exceptions.get(found.date), ...changes });
      }
      return this.#find(calendar, id).event;
    });
  }

  remove(accessToken: string, calendar: string, id: string, sendUpdates: SendUpdates): Promise<void> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`remove ${calendar} ${id} send=${sendUpdates}`);
      const found = this.#find(calendar, id);
      if (found.date === undefined) { this.stored.set(calendar, this.#calendar(calendar).filter((event) => event !== found.stored)); } else { this.#state(found.stored.id).cancelled.add(found.date); }
    });
  }

  /**
   * Sync pages: a window's occurrences, 2 a page; the last page's sync token keeps a snapshot of the window, and a
   * later call with it gives what changed since (changed or new, and `cancelled` for what is gone). `expireSyncTokens`
   * forgets them all (Google's 410).
   */
  changes(accessToken: string, calendar: string, query: ChangesQuery): Promise<ChangesPage> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`changes ${calendar}${query.syncToken === undefined ? '' : ' sync'}`);
      const kept = query.syncToken === undefined ? undefined : this.#syncTokens.get(query.syncToken);
      if (query.syncToken !== undefined && kept === undefined) { throw new SyncExpired('Google no longer has the changes since the last sync.'); }
      const window = kept?.window ?? { ...(query.timeMin === undefined ? {} : { timeMin: query.timeMin }), ...(query.timeMax === undefined ? {} : { timeMax: query.timeMax }) };
      const now = this.#expanded(calendar, { ...window, maxResults: 2_500 });
      const all = kept === undefined ? now : [
        ...now.filter((event) => kept.events.get(event.id) !== JSON.stringify(event)),
        ...[...kept.events.keys()].filter((id) => !now.some((event) => event.id === id)).map((id): GoogleEvent => ({ id, status: 'cancelled' })),
      ];
      const from = Number(query.pageToken ?? '0');
      // Google gives times in the zone asked for (else each calendar's own); the instants are the same
      const zoned = (time: GoogleEvent['start']): GoogleEvent['start'] => (time?.dateTime === undefined || query.timeZone === undefined ? time : { ...time, dateTime: isoIn(Date.parse(time.dateTime), query.timeZone) });
      const items = all.slice(from, from + 2).map((event) => (event.status === 'cancelled' ? event : { ...event, start: zoned(event.start), end: zoned(event.end) }));
      if (from + 2 < all.length) { return { items, nextPageToken: String(from + 2) }; }
      this.#tokens += 1;
      const token = `sync-${String(this.#tokens)}`;
      this.#syncTokens.set(token, { window, events: new Map(now.map((event) => [event.id, JSON.stringify(event)])) });
      return { items, nextSyncToken: token };
    });
  }

  /** Forget every sync token, as Google does after a while (the next sync with one is told to start over). */
  expireSyncTokens(): void {
    this.#syncTokens.clear();
  }

  freebusy(accessToken: string, query: { timeMin: string; timeMax: string; items: readonly string[] }): Promise<FreeBusyAnswer> {
    return this.#authorized(accessToken, () => {
      this.calls.push(`freebusy ${query.items.join(',')}`);
      const min = Date.parse(query.timeMin);
      const max = Date.parse(query.timeMax);
      const within = (span: { start: string; end: string }) => Date.parse(span.end) > min && Date.parse(span.start) < max;
      const calendars: FreeBusyAnswer['calendars'] = {};
      for (const item of query.items) {
        if (item === 'primary') {
          calendars[item] = { busy: this.#expanded('primary', { timeMin: query.timeMin, timeMax: query.timeMax, maxResults: 2_500 }).filter((event) => event.transparency !== 'transparent' && event.start?.dateTime !== undefined).map((event) => ({ start: event.start?.dateTime ?? '', end: event.end?.dateTime ?? '' })) };
        } else {
          const busy = this.people.get(item);
          calendars[item] = busy === undefined ? { busy: [], errors: [{ domain: 'global', reason: 'notFound' }] } : { busy: busy.filter(within) };
        }
      }
      return { calendars };
    });
  }

  /** Make an access token stop working, as an expired one does. */
  expire(accessToken: string): void {
    this.live.delete(accessToken);
  }

  #access(): TokenAnswer {
    const token = `access-${(this.#issued += 1)}`;
    this.live.add(token);
    return { access_token: token, expires_in: 3_600 };
  }

  #calendar(calendar: string): GoogleEvent[] {
    const events = this.stored.get(calendar);
    if (events === undefined) { throw new GoogleProblem('not-found', 'Google has no such event or calendar.'); }
    return events;
  }

  #state(series: string): SeriesState {
    let state = this.#series.get(series);
    if (state === undefined) {
      state = { exceptions: new Map(), cancelled: new Set() };
      this.#series.set(series, state);
    }
    return state;
  }

  /** A series' occurrence on a date, as Google gives it (the series' fields, its own times, its changes). */
  #occurrence(series: GoogleEvent, date: string): GoogleEvent {
    const { recurrence: _recurrence, ...base } = series;
    const day = (time: string) => time.slice(0, 10);
    let start: GoogleEvent['start'];
    let end: GoogleEvent['end'];
    if (series.start?.date !== undefined) {
      const days = Math.round((Date.parse(series.end?.date ?? series.start.date) - Date.parse(series.start.date)) / 86_400_000);
      start = { date };
      end = { date: addDays(date, days) };
    } else {
      const first = Date.parse(series.start?.dateTime ?? '');
      const length = Date.parse(series.end?.dateTime ?? '') - first;
      const at = first + (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${day(new Date(first).toISOString())}T00:00:00Z`));
      start = { dateTime: new Date(at).toISOString(), ...(series.start?.timeZone === undefined ? {} : { timeZone: series.start.timeZone }) };
      end = { dateTime: new Date(at + length).toISOString(), ...(series.end?.timeZone === undefined ? {} : { timeZone: series.end.timeZone }) };
    }
    const changes = this.#state(series.id).exceptions.get(date);
    return { ...base, start, end, ...changes, id: `${series.id}_${date.replace(/-/g, '')}`, recurringEventId: series.id, originalStartTime: start };
  }

  /** The dates a series happens on (deleted ones left out), up to a bound. */
  #dates(series: GoogleEvent, until: string): string[] {
    const line = ruleLine(series.recurrence);
    if (line === undefined) { return []; }
    const first = series.start?.date ?? new Date(Date.parse(series.start?.dateTime ?? '')).toISOString().slice(0, 10);
    const cancelled = this.#state(series.id).cancelled;
    const rule = parseRule(line);
    // an UNTIL time ends the series at that instant, so an occurrence later that day is out
    const last = rule.until === undefined ? Number.POSITIVE_INFINITY : untilInstant(rule.until);
    return [...ruleDates(rule, first, until)].filter((date) => !cancelled.has(date) && Date.parse(this.#occurrence(series, date).start?.dateTime ?? `${date}T00:00:00Z`) <= last);
  }

  /** A calendar's events in a range, each series as its occurrences, earliest first. */
  #expanded(calendar: string, query: EventQuery): GoogleEvent[] {
    const min = query.timeMin === undefined ? Number.NEGATIVE_INFINITY : Date.parse(query.timeMin);
    const max = query.timeMax === undefined ? Number.POSITIVE_INFINITY : Date.parse(query.timeMax);
    const until = Number.isFinite(max) ? new Date(max + 2 * 86_400_000).toISOString().slice(0, 10) : '2100-01-01';
    const at = (event: GoogleEvent) => Date.parse(event.start?.dateTime ?? event.start?.date ?? '');
    return this.#calendar(calendar)
      .flatMap((event) => (event.recurrence === undefined ? [event] : this.#dates(event, until).map((date) => this.#occurrence(event, date))))
      .filter((event) => at(event) >= min && at(event) < max)
      .sort((a, b) => at(a) - at(b));
  }

  /** An event by id: a single event, a series, or an occurrence (`<series>_<yyyymmdd>`). */
  #find(calendar: string, id: string): { stored: GoogleEvent; event: GoogleEvent; date?: string } {
    const direct = this.#calendar(calendar).find((event) => event.id === id);
    if (direct !== undefined) { return { stored: direct, event: direct }; }
    const match = /^(.+)_(\d{4})(\d{2})(\d{2})$/.exec(id);
    const series = match === null ? undefined : this.#calendar(calendar).find((event) => event.id === match[1] && event.recurrence !== undefined);
    const date = match === null ? '' : `${match[2] ?? ''}-${match[3] ?? ''}-${match[4] ?? ''}`;
    if (series === undefined || !this.#dates(series, date).includes(date)) { throw new GoogleProblem('not-found', 'Google has no such event or calendar.'); }
    return { stored: series, event: this.#occurrence(series, date), date };
  }

  #authorized<T>(accessToken: string, work: () => T): Promise<T> {
    if (!this.live.has(accessToken)) { return Promise.reject(new GoogleProblem('unauthorized', 'Google refused the access token.')); }
    try {
      return Promise.resolve(work());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
