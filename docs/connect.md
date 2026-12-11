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

## What fnloom.com never signs in with

fnloom.com's Google app asks only for scopes Google calls *sensitive* at most. Google's *restricted* scopes (every Gmail
scope and `https://mail.google.com/`, and Drive's broad ones such as `drive` and `drive.readonly`) need a yearly paid
security assessment (CASA) that fnloom.com doesn't have, so neither fnloom.com nor the hub ever asks for one through
fnloom Connect (`RESTRICTED_GOOGLE_SCOPES` in `@fnloom/core`). A system that needs one is offered only "Use your own
app", and Settings › Sign-in apps says why. Some systems ask for less through fnloom.com instead (`fnloomScopes`,
below): Google Drive through fnloom.com reads only the files a person picks.

A Google Drive sign-in made through fnloom.com before 2026-12-10 holds `drive.readonly`: it keeps working, with a
note on its account line, until it is made again; after that it gets only what fnloom.com allows.

## Use your own Google app

A Google app of your own (a Google Cloud project with an OAuth client) is how a hub gets all of a person's Google Drive
and, once the Gmail system is out, Gmail. It costs nothing. Without Google's verification it is limited to 100 people
in all, and each sees Google's "Google hasn't verified this app" warning once; that is fine for a household or a small
team. In a Google Workspace organization, an **Internal** app needs no verification and has no such limit, but only
the organization's own accounts can use it.

What each Google system does each way:

| System | Through fnloom.com | Through your own Google app |
|---|---|---|
| Google Drive (source) | `drive.file`: only the files the person picks in Google's picker on fnloom.com (the source's **Pick files in Google Drive** choice opens it), and the changes to them. A folder picked on its own brings nothing in: pick the files in it. | `drive.readonly`: any folder or shared drive, all of My Drive, kept in step through Drive's change feed. |
| Google Calendar | `calendar.events` and `calendar.calendarlist.readonly`: the same either way. | The same. |
| Gmail (coming) | Never (Gmail's scopes are restricted). | Every Gmail scope it asks for. |

Steps (Google Cloud console, https://console.cloud.google.com; about 15 minutes):

1. **A project**: the project picker > **New project** (any name, such as "fnloom at home").
2. **APIs**: APIs & Services > Library: turn on the **Google Drive API** and the **Google Calendar API** (and, for the
   Gmail system, the **Gmail API**).
3. **Google Auth Platform** (https://console.cloud.google.com/auth/overview) > Get started. **Branding**: an app name
   people will see on Google's consent page, your email as the support and developer contact. Authorized domains
   only matter for a hub on a public domain.
4. **Audience**: **External** (or **Internal** for a Workspace organization's own accounts). Then **Publish app**, so
   the publishing status is **In production**. In *Testing*, Google lets in only the test users you list and its
   refresh tokens run out after 7 days (everyone signs in again weekly). In production you list no test users: anyone
   with the link can sign in, up to the 100-person limit until the app is verified. Don't ask Google to verify it;
   the warning is expected.
5. **Data access** > Add or remove scopes: `openid`, `…/auth/userinfo.email`, `https://www.googleapis.com/auth/drive.readonly`,
   `https://www.googleapis.com/auth/calendar.events`, `https://www.googleapis.com/auth/calendar.calendarlist.readonly`
   (and the Gmail system's, when you add it). **Settings › Sign-in apps** lists the exact scopes this hub's systems
   ask for, under Google.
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
`localhost`; else (a phone on `http://192.168.1.20:4420`) the hub's https address on that network, and back to the
plain http page afterwards. With the hub's secure address turned off, a browser on plain http on the network is told
to open the secure address, or to connect from the hub's own computer.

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
