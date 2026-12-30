# Signing in to Google, Microsoft, Dropbox, GitHub, GitLab and Zendesk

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

**Zendesk** has no fnloom.com way: every company's Zendesk is its own address (`https://yourcompany.zendesk.com`), with
its own OAuth clients. An admin adds one in Zendesk (Admin Center › Apps and integrations › APIs › OAuth clients, a
confidential client with the hub's redirect URL) and enters its unique identifier, its secret and the Zendesk address in
Settings › Sign-in apps (or `FNLOOM_OAUTH_ZENDESK_CLIENT_ID`, `_SECRET` and `FNLOOM_OAUTH_ZENDESK_URL`, all three). A
person may instead paste a token with the Zendesk address: an API token as `you@example.com/token:YOUR_TOKEN` (sent as
HTTP Basic) or an OAuth access token (sent as a bearer).

## The calendars' scopes

What google-calendar and outlook-calendar ask for. The **base** scopes are what fnloom Connect allows today, so
"Sign in through fnloom.com" stays offered; the **extras** are asked of a hub's own app only (`signInScopes` in
`systems/calendar-kit`: `scopes` both, `fnloomScopes` the base, on a hub that knows a scope list per sign-in way;
on an older hub, the base only).

| System | Scope | Base or extra | Why |
|---|---|---|---|
| google-calendar | `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | base | the person's calendars (`list_calendars`, the settings pickers) |
| | `https://www.googleapis.com/auth/calendar.events` | base | read, add, change, cancel and delete events; invite guests; answer invitations |
| | `https://www.googleapis.com/auth/calendar.events.freebusy` | extra | other people's free/busy (`availability`, `suggest_meeting_times`) |
| outlook-calendar | `Calendars.ReadWrite` | base | events, answers, cancelling, free/busy (`getSchedule`, so `availability`) |
| | `Calendars.Read.Shared` | extra | meeting times across people (`findMeetingTimes`, so `suggest_meeting_times`) |

- An account whose sign-in lacks an extra gets `needs-permission` from the fns that need it, saying to sign in again to
  allow free/busy (through fnloom.com: once it allows them, or with the hub's own app); everything else works.
- **For fnloom.com Connect to give the extras:** its Google app adds `calendar.events.freebusy` (a sensitive scope:
  the OAuth consent screen's scopes and the app's verification), its Microsoft app the delegated Graph permission
  `Calendars.Read.Shared`, and the Connect server's provider lists name them. Then the calendars' `fnloomScopes`
  can take the extras too.
- **A hub's own app** adds the same: the scope on Google's OAuth consent screen, the delegated permission on the Entra
  app (an organization that limits consent grants it again).
- Other people's free/busy and meeting times on Outlook work for work and school accounts only: Graph's
  `getSchedule` and `findMeetingTimes` don't support personal Microsoft accounts.

## What fnloom.com never signs in with

fnloom.com's Google app asks only for scopes Google calls *sensitive* at most. Google's *restricted* scopes (every Gmail
scope and `https://mail.google.com/`, and Drive's broad ones such as `drive` and `drive.readonly`) need a yearly paid
security assessment (CASA) that fnloom.com doesn't have, so neither fnloom.com nor the hub ever asks for one through
fnloom Connect (`RESTRICTED_GOOGLE_SCOPES` in `@fnloom/core`). A system that needs one is offered only "Use your own
app", and Settings › Sign-in apps says why. Until the hub has its own Google app, such a system's connect page says
it needs setting up and links the guide below (`ownAppGuide` in `@fnloom/core`). Some systems ask for less through fnloom.com instead (`fnloomScopes`,
below): Google Drive through fnloom.com reads only the files a person picks.

A Google Drive sign-in made through fnloom.com before 2026-12-10 holds `drive.readonly`: it keeps working, with a
note on its account line, until it is made again; after that it gets only what fnloom.com allows.

## Use your own Google app

A Google app of your own (a Google Cloud project with an OAuth client) is how a hub gets all of a person's Google Drive
and Gmail (the Pro `gmail` system). It costs nothing. Without Google's verification it is limited to 100 people
in all, and each sees Google's "Google hasn't verified this app" warning once; that is fine for a household or a small
team. In a Google Workspace organization, an **Internal** app needs no verification and has no such limit, but only
the organization's own accounts can use it.

What each Google system does each way:

| System | Through fnloom.com | Through your own Google app |
|---|---|---|
| Google Drive (source) | `drive.file`: only the files the person picks in Google's picker on fnloom.com (the source's **Pick files in Google Drive** choice opens it), and the changes to them. A folder picked on its own brings nothing in: pick the files in it. | `drive.readonly`: any folder or shared drive, all of My Drive, kept in step through Drive's change feed. |
| Google Calendar | `calendar.events` and `calendar.calendarlist.readonly` (the base scopes, [above](#the-calendars-scopes)). | The same, plus `calendar.events.freebusy` for other people's free/busy. |
| Gmail (Pro) | Never (Gmail's scopes are restricted). | `gmail.modify` (read, label, archive, trash, draft and send; not permanent delete) and `contacts.readonly` + `contacts.other.readonly` (finding an address). |

Steps (Google Cloud console, https://console.cloud.google.com; about 15 minutes):

1. **A project**: the project picker > **New project** (any name, such as "fnloom at home").
2. **APIs**: APIs & Services > Library: turn on the **Google Drive API** and the **Google Calendar API** (and, for the
   Gmail system, the **Gmail API** and the **People API**, which finds contacts).
3. **Google Auth Platform** (https://console.cloud.google.com/auth/overview) > Get started. **Branding**: an app name
   people will see on Google's consent page, your email as the support and developer contact. Authorized domains
   only matter for a hub on a public domain.
4. **Audience**: **External** (or **Internal** for a Workspace organization's own accounts). Then **Publish app**, so
   the publishing status is **In production**. In *Testing*, Google lets in only the test users you list and its
   refresh tokens run out after 7 days (everyone signs in again weekly). In production you list no test users: anyone
   with the link can sign in, up to the 100-person limit until the app is verified. Don't ask Google to verify it;
   the warning is expected.
5. **Data access** > Add or remove scopes: `openid`, `…/auth/userinfo.email`, `https://www.googleapis.com/auth/drive.readonly`,
   `https://www.googleapis.com/auth/calendar.events`, `https://www.googleapis.com/auth/calendar.calendarlist.readonly`,
   `https://www.googleapis.com/auth/calendar.events.freebusy` (other people's free/busy), and for Gmail
   `https://www.googleapis.com/auth/gmail.modify`, `https://www.googleapis.com/auth/contacts.readonly` and
   `https://www.googleapis.com/auth/contacts.other.readonly` (Gmail's is restricted: fine for your own app, up to the
   100-person limit). **Settings › Sign-in apps** lists the exact scopes this hub's systems ask for, under Google.
6. **Clients** > Create client > **Web application**. **Authorized redirect URIs**: the hub's
   `<FNLOOM_URL>/connect/callback`, as Settings › Sign-in apps shows it (`http://localhost:4420/connect/callback`
   on the hub's own computer; Google takes plain `http` only for `localhost`, otherwise an `https` address on a
   public domain, not a bare network address like `192.168.1.20`). Create, and copy the **client id** and **client
   secret**.
7. In fnloom: **Settings › Sign-in apps › Google**, enter the client id and secret. (Or give them to `fnloom start`
   as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, which become the hub's `FNLOOM_OAUTH_GOOGLE_CLIENT_ID` and
   `_SECRET`; one entered in Settings wins.)
8. People who had signed in to Google through fnloom.com sign in again (their sign-ins say so). On Google's page each
   person sees "Google hasn't verified this app": **Advanced** > **Go to <your app> (unsafe)**, then allows access.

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
`localhost`; else the hub's https address on that network, and back to the plain http page afterwards. On a phone that
address has the hub's own certificate, which the phone warns about ("Your connection is not private"), so on a phone
(plain http on the network, a Tailscale address) **sign in with a code** instead (below): it never sends the browser
back to the hub. With the hub's secure address turned off, a browser on plain http on the network is told the same.

## Sign in with a code

For a browser fnloom.com can't send back to the hub: a phone on the home network over plain http
(`http://192.168.1.20:4420`), or a Tailscale address. Nothing ever opens the hub's address, so there is no certificate
warning and nothing to install on the phone.

1. On the system's page (or the add-source wizard), choose **Sign in with a code**. On plain http at a network address
   it is the first button, and the page says why; on `localhost` or https the usual sign-in comes first and the code is
   offered beside it. When a sign-in can't come back (the "fnloom.com can only send you back…" message), the message
   offers **Sign in with a code instead**.
2. The hub asks fnloom.com for a code and shows it (`XXXX-XXXX`) with a **Copy** button, the link
   (`https://fnloom.com/connect/code`) and a QR code of the link with the code filled in.
3. Open the link on this device or any other (a computer is fine) and enter the code. fnloom.com shows the hub's name
   (Settings › Hub's name), its address, and the internet address the request came from, the provider, and what the hub
   will be allowed to do. Check that it is your hub, then **Continue** and sign in to the provider there. If someone
   sent you a code, cancel: whoever runs the hub that asked would get your account.
4. The hub asks fnloom.com every few seconds (as often as fnloom.com allows) until it is done, then stores the account
   exactly as the usual sign-in does: through fnloom.com, with its scopes, added beside your other accounts, or renewing
   the one it is (**Reconnect with a code** names your account to the provider). The hub's page turns from "Waiting…"
   into "Connected as …".

A code works once, for 10 minutes; **Cancel** stops the hub waiting, and **Get a new code** starts again. The tokens
come to the hub sealed to a one-time key only the hub holds, the same as the usual sign-in. A code is only through
fnloom.com: a provider an admin gave the hub's own app for (Settings › Sign-in apps) signs in through that app instead.
A sign-in with a code waiting when the hub restarts ends; get a new code.

## Several accounts per person

A person may connect more than one account to a system, such as a work and a personal Google account. On the
system's page (and in **Settings › Connections**, which lists every system's accounts in one place) each account shows
its email, the name the person gave it ("work"), its state and whether it is the **default**: the account the chat uses
when nobody names one. The first account connected is the default; **Make default** moves it, and disconnecting the
default makes the newest connected account left the default. **Add another account** signs in again: signing in to an
account that is already connected (after it expired, say) renews that one, keeping its settings, switches, sharing and
name, rather than adding it twice. **Reconnect** on an account (or Reconnect with a code) names that account to Google
or Microsoft, so the provider signs in to it with no account chooser: the hub's own app adds its email as the
provider's `login_hint`, and a sign-in through fnloom.com sends it to fnloom.com as `login_hint`, which passes it on
(redirect and code alike). Adding an account names none, and Google shows its account chooser. Each account has its own settings, fn switches and sharing, and its own tokens,
refreshed on their own.

**One account everywhere** (2026-12-11). A context source's sign-in step lists the person's accounts with the kind's
provider, and its **Add another account** makes a normal account on the provider's connect page (the kind's own
system's page when it has one, else a page that signs in to that provider, the one the person already has accounts
on first), asking for the page's access and the kind's together, so it shows there and in Settings › Connections like
any other; signing in to an account the page already has renews that one. Only a provider no connect page signs in to
(GitHub, GitLab) keeps a sign-in of the source's own. At start, a source that signed in on its own is moved to the
person's account for the same email and provider when that account covers the kind, and a source sign-in no source
names any more is folded into that account (removed); one a source still names keeps working as it was.
**Disconnecting** an account sources sign in with asks first (on its page and in Settings › Connections), listing
those sources and saying they pause until the person signs in again (`connectionSources`).

A fn whose system lets a call name the account (`connectAccount`, below) takes it as its `account` arg: "add it to my
work calendar" acts as the account named `work`, or as `ada@work.example`. A call that names none uses the default; one
that names an account the person hasn't connected is refused, listing the ones they have. When the default needs
connecting again, calls that name no account wait for that rather than quietly use another account.

Accounts are private: only their person sees them, names them or picks the default. Someone an account is shared with
acts through that one account and sees no others; admins see only how many sign-ins each provider has
(**Settings › Sign-in apps**). Connections stored before several accounts each became their person's default.

## Calendar sync

google-calendar and outlook-calendar can keep a copy of some of a person's calendars on the hub, as that person's own
**Calendar event** records (`google-calendar/CalendarEvent`, `outlook-calendar/CalendarEvent`): searchable by words
and meaning, shown on the Data page, readable with `records_find`, and kept up to date in the background.

- **Turning it on** is per account and per calendar: `sync_on` (or **Sync › Turn on** on the system's page) with the
  calendars, how far back (default 365 days; 0 for everything) and ahead (default 730 days), what to keep (`basic`:
  when, title, place, guests, how it repeats, the video call; `notes`: and the description) and how often (default
  every 5 minutes, at least 5). It asks once, on a card saying what is copied; "always" covers later ones.
- **Controls:** `sync_status` (state, last and next sync, how many are kept, the backlog, storage, the last problem),
  `sync_pause` / `sync_resume` (at once; the cursor and the copy stay), `sync_now`, `sync_start_over` (copies
  everything again, updating each record in place), `sync_off` (the copy stays, each record marked `syncing: false`)
  and `sync_delete_records` (only for a sync that is off; asks every time). The Connect page's **Sync** section has
  the same buttons.
- **How it follows changes:** Google's `events.list` with a `syncToken` (`singleEvents`, `showDeleted`), Graph's
  `calendarView/delta` with its delta link. Each occurrence of a repeating event is its own record. A cursor the
  service no longer knows (Google's 410, Graph's `SyncStateNotFound`) copies everything again and removes what is gone.
  The cursor and progress live in the system's own store (`sync_scopes`, `sync_items`).
- **In the background:** turning a sync on saves the person a fn of the system's `sync` kind; every few minutes the
  system starts it as them (`ctx.runs.start`, background priority), and it calls `sync_now` for each account due,
  which is how it gets the person's fresh token. A busy service waits longer each time (up to an hour).
- **`ext`:** every record has an `ext` area (`ext.<system>`, `ext.person`) for fields other processes add. A sync
  never writes it, and starting over keeps it.
- Times are in UTC for now; the person's own zone comes with the time zone work.
- An admin may cap the room one person's copy takes (`syncMaxMegabytes` in the system's config).

## For system authors

A system that acts as a person at one of these providers declares `connect: { …, how: { flow: 'provider', provider,
scopes } }` and needs no connect code: its runs get `RunConnection.credentials` as a fresh `ProviderToken`. A system
that offers a kind of context source declares it in `sources` with `connect: { provider, scopes, fnloomScopes?,
tokenPaste? }`; every source call carries the source's token as `request.connection`. `fnloomScopes` are asked for
instead when the sign-in goes through fnloom.com (it never takes a restricted Google scope): Google Drive declares
`scopes: [drive.readonly]` and `fnloomScopes: [drive.file]`, and works with what the sign-in was given. A `pick`
field's choices may include one with `link` (an https page, such as fnloom.com's Drive picker): the wizard shows it
as a link and asks for the choices again when the person comes back. Throw `ConnectionNeeded` when the service refuses a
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
