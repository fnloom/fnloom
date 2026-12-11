# Signing in to Google, Microsoft, Dropbox, GitHub and GitLab

Some systems act as a person at a well-known service: Google Calendar, an Outlook calendar, and the context sources
that read a Drive folder, a SharePoint library, a Dropbox folder or a repository. The hub signs each person in to the
service itself, keeps the tokens as that person's secret, refreshes them, and hands a system only a fresh access token.

## Two ways, per provider

An admin picks, per provider, in **Settings › Sign-in apps**:

- **Sign in through fnloom.com** (fnloom Connect, the default). Works on a hub with no public address and no OAuth app
  of its own, such as one on `localhost`. Offered when fnloom.com signs in to that provider with every scope the
  hub's systems need. The hub reads fnloom.com's list (`GET https://fnloom.com/api/connect/providers`) at most once an
  hour and keeps the last answer when fnloom.com can't be reached.
- **Use your own app.** The admin registers an OAuth app with the provider, enters its client id and secret (and, for
  GitHub Enterprise Server or a self-managed GitLab, its address), and registers the hub's redirect URL,
  `<FNLOOM_URL>/connect/callback`. Once set, every sign-in to that provider goes through it and fnloom.com is never
  contacted for it. The hub's settings can set one too (`FNLOOM_OAUTH_<PROVIDER>_CLIENT_ID` and `_SECRET`); one an admin
  enters wins.

Switching a provider from one way to the other asks the people who signed in the other way to sign in again (their
connections show as needing a new sign-in; a source that used one pauses until it is reconnected). `FNLOOM_CONNECT_SERVICE=off`
turns fnloom.com off; then only "Use your own app" is offered, and the page says why.

## The calendars' scopes

What google-calendar and outlook-calendar ask for (`connect.how.scopes`; the same list the hub checks against
fnloom.com's before it offers signing in through it):

| System | Scopes | Why |
|---|---|---|
| google-calendar | `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | the person's calendars (`list_calendars`, the settings pickers) |
| | `https://www.googleapis.com/auth/calendar.events` | read, add, change, cancel and delete events; invite guests; answer invitations |
| | `https://www.googleapis.com/auth/calendar.events.freebusy` | other people's free/busy (`availability`, `suggest_meeting_times`) |
| outlook-calendar | `Calendars.ReadWrite` | read, add, change, cancel and delete events; answer invitations; free/busy (`getSchedule`) |
| | `Calendars.Read.Shared` | meeting times across people (`findMeetingTimes`) |

The system's own older sign-in also asks for `openid` and `email` (Google) or `offline_access` (Microsoft).

- **Until fnloom.com allows every one of them**, the hub doesn't offer "Sign in through fnloom.com" for that provider's
  calendar (it says which scope is missing), and only "Use your own app" works. fnloom.com's Google and Microsoft
  apps must add `calendar.events.freebusy` (Google: a sensitive scope, so in the OAuth consent screen's scopes and the
  app's verification) and `Calendars.Read.Shared` (Microsoft: a delegated Graph permission on the app registration),
  and the fnloom.com Connect server's provider list must name them.
- **A hub's own app** needs the same: on Google's OAuth consent screen add the scope; on the Entra app add the
  delegated permission (an organization that limits consent grants it again).
- **People connected before** keep working for everything else; `availability` and `suggest_meeting_times` fail
  with "connect your calendar again" until they sign in again and allow the new scope.
- Other people's free/busy and meeting times on Outlook work for work and school accounts only: Graph's
  `getSchedule` and `findMeetingTimes` don't support personal Microsoft accounts.

## How fnloom Connect keeps tokens safe

1. For each sign-in the hub makes a one-time key pair and a signed state, and sends the browser to fnloom.com with
   the public key, the state and its own `/connect/callback` address.
2. fnloom.com sends the browser to the provider (with PKCE), trades the code with its client secret, seals the tokens
   to the hub's public key (X25519 + AES-256-GCM), and keeps only the sealed text, in memory, for a few minutes, under
   a one-time handle.
3. The browser comes back to the hub with the handle. The hub claims it over its own connection to fnloom.com and opens
   it with the private key, which never left the hub. A handle works once; fnloom.com keeps nothing after the claim
   and logs no tokens, codes or handles.
4. Refreshing goes through fnloom.com (the provider wants the client secret); fnloom.com passes the answer on and keeps
   nothing.

fnloom.com sends a browser straight back only to a loopback address; for any other hub address it first asks the
person to confirm the hub they are connecting.

fnloom.com takes only an https return address, or plain http on the hub's own computer (`localhost`). So the hub
picks it per sign-in: `FNLOOM_URL` when that is https; else the address the browser is on, when it is https or
`localhost`; else (a phone on `http://192.168.1.20:4420`) the hub's https address on that network, and back to the
plain http page afterwards. With the hub's secure address turned off, a browser on plain http on the network is told
to open the secure address, or to connect from the hub's own computer.

## Several accounts per person

A person may connect more than one account to a system, such as a work and a personal Google account. On the
system's page (and in **Settings › Connections**, which lists every system's accounts in one place) each account shows
its email, the name the person gave it ("work"), its state and whether it is the **default**: the account the chat uses
when nobody names one. The first account connected is the default; **Make default** moves it, and disconnecting the
default makes the newest connected account left the default. **Add another account** signs in again: signing in to an
account that is already connected (after it expired, say) renews that one, keeping its settings, switches, sharing and
name, rather than adding it twice. Each account has its own settings, fn switches and sharing, and its own tokens,
refreshed on their own.

A fn whose system lets a call name the account (`connectAccount`, below) takes it as its `account` arg: "add it to my
work calendar" acts as the account named `work`, or as `ada@work.example`. A call that names none uses the default; one
that names an account the person hasn't connected is refused, listing the ones they have. When the default needs
connecting again, calls that name no account wait for that rather than quietly use another account.

Accounts are private: only their person sees them, names them or picks the default. Someone an account is shared with
acts through that one account and sees no others; admins see only how many sign-ins each provider has
(**Settings › Sign-in apps**). Connections stored before several accounts each became their person's default.

## For system authors

A system that acts as a person at one of these providers declares `connect: { …, how: { flow: 'provider', provider,
scopes } }` and needs no connect code: its runs get `RunConnection.credentials` as a fresh `ProviderToken`. A system
that offers a kind of context source declares it in `sources` with `connect: { provider, scopes, tokenPaste? }`; every
source call carries the source's token as `request.connection`. Throw `ConnectionNeeded` when the service refuses a
token: the person is asked to sign in again. See [extending.md](extending.md#systems-that-offer-context-sources).

To let a call pick one of the person's accounts, a fn adds `account: accountArg()` (from `@fnloom/sdk`) to its args and
`connectAccount: { arg: 'account' }` to its declaration. The hub picks that account's connection before the run
starts; the run sees it as `ctx.connection.account`, and every account of the person's to the system as
`ctx.connection.accounts` (the default first; `accountsOf(ctx.connection)` lists them without credentials). A fn that
declares nothing acts as the default account. The authoring guide (`packages/sdk/AUTHORING.md`, Per-person systems)
has the details.

Each provider sign-in also says how it was made, so a system can choose what to do: `via` is `connect` (through
fnloom.com, limited to the scopes fnloom.com allows) or `own` (the hub's own app, or a pasted token), and `scopes` are
the scopes granted. They are on `ctx.connection.account`, on every `ProviderToken` (a provider-flow run's credentials,
a source call's `request.connection`), and kept in plain on the connection (sign-ins made before were filled from their
tokens when the hub started). Google Drive through `connect` works on picked files (`drive.file`); through `own` with
`drive.readonly`, on the whole Drive; Gmail can't go through fnloom.com, so it asks for the hub's own Google app.
